import {
  saveBookOptimized,
  updateBookMeta,
  getAllBookMeta,
  getBookToc,
  getChapterHtml,
  getPdfBytes,
  deleteBooksByIds,
  clearAllBooks,
  saveLinkedFolder,
  getLinkedFolders,
  deleteLinkedFolder,
  saveSettings,
  loadSettings,
  getAllChaptersForBook,
  saveBookmark,
  getBookmarksForBook,
  getAllBookmarks,
  deleteBookmark,
  saveNoteRecord,
  getAllNotes,
  deleteNoteAndCards,
  syncCardsForNote,
  getAllCards,
  saveCardRecord,
} from './storage.js';

const SUPPORTED_EXT_RE = /\.(epub|docx|pdf|mobi|prc|azw|fb2|fb2\.zip|txt)$/i;

const FONT_STACKS = {
  plexsans: "'PlexSansLocal', -apple-system, BlinkMacSystemFont, sans-serif",
  atkinson: "'AtkinsonLocal', 'PlexSansLocal', -apple-system, sans-serif",
  lexend: "'LexendLocal', 'RubikLocal', 'NunitoLocal', sans-serif",
  ptsans: "'PTSansLocal', -apple-system, sans-serif",
  rubik: "'RubikLocal', 'NunitoLocal', sans-serif",
  literata: "'LiterataLocal', 'Iowan Old Style', Georgia, serif",
  lora: "'LoraLocal', 'Palatino Linotype', Georgia, serif",
  garamond: "'GaramondLocal', Garamond, 'Times New Roman', serif",
  ptserif: "'PTSerifLocal', 'Times New Roman', Georgia, serif",
  plexserif: "'PlexSerifLocal', Georgia, serif",
  merriweather: "'MerriweatherLocal', Georgia, serif",
  inter: "'InterLocal', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif",
  nunito: "'NunitoLocal', 'InterLocal', -apple-system, sans-serif",
  system: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, sans-serif",
  georgia: "Georgia, 'Palatino Linotype', 'Book Antiqua', serif",
  mono: "'SF Mono', ui-monospace, 'JetBrains Mono', Menlo, Consolas, monospace",
  dyslexic: "'NunitoLocal', 'InterLocal', Verdana, Arial, sans-serif",
};

const THEME_META_COLORS = {
  paper: '#FBFBFD', sepia: '#F6EFE2', parchment: '#EFE6D5', eink: '#F2F2F2',
  forest: '#E9F1EC', slate: '#14161A', nord: '#242933', amoled: '#000000',
};
const DARK_THEMES = new Set(['slate', 'nord', 'amoled']);
const ACCENT_PALETTES = {
  blue: { main: '#0071E3', soft: 'rgba(0, 113, 227, 0.14)' },
  violet: { main: '#7C3AED', soft: 'rgba(124, 58, 237, 0.15)' },
  emerald: { main: '#0D9488', soft: 'rgba(13, 148, 136, 0.15)' },
  amber: { main: '#D97706', soft: 'rgba(217, 119, 6, 0.16)' },
  coral: { main: '#E11D48', soft: 'rgba(225, 29, 72, 0.15)' },
  graphite: { main: '#475569', soft: 'rgba(71, 85, 105, 0.16)' },
};
let currentChapterWordCount = 0;
let wakeLockSentinel = null;
let ttsSpeaking = false;


const DEFAULT_PREFS = {
  theme: 'paper', font: 'literata', align: 'left', columns: 1,
  fontSize: 19, lineHeight: 1.72, maxWidth: 720,
  brightness: 100, warmth: 0, tapZones: true, shelfView: 'grid',
  bionicEnabled: false, bionicFixation: 45, bionicSaccade: 1,
  beelineEnabled: false, beelinePalette: 'classic',
  focusRuler: false, rulerHeight: 110, rulerOpacity: 58,
  chunking: false, noiseMode: 'off', noiseVol: 35, rsvpWpm: 300,
  autoTheme: false, accent: 'blue', paperGrain: false,
  customBg: '#FAF7F0', customText: '#24211D', ttsRate: 1.0, wakeLock: false,
  paraGap: 1.05, letterSpacing: 0, spotlight: false, dialogues: false,
  autoScroll: false, autoScrollSpeed: 45,
  sortBy: 'recent', pdfViewMode: 'canvas',
  wordSpacing: 0, anchors: false, antiZoneOut: false, activePreset: 'custom',
  blurReveal: false, tactileAudio: false, swipeAutoPace: false, swipeSubtitles: false,
};

let prefs = { ...DEFAULT_PREFS };
let wasmReady = false;

// On-Demand Elastic Worker Pool:
// Keeps 1 lightweight persistent Worker for reading, spawns burst Workers only during bulk imports.
let primaryWorker = null;
let rpcCounter = 0;
const pendingRpc = new Map();

let allBooksCache = [];
let searchQuery = '';
let formatFilter = 'ALL';
let selectMode = false;
const selectedIds = new Set();
let cancelImportFlag = false;

let pdfjsLib = null;
let currentBookMeta = null;
let currentBookToc = null; // { id, hasPdf, chaptersMeta: [{ id, title }] }
let currentChapterIdx = 0;
let currentPdfDoc = null;
let currentPdfRenderTask = null;
let pdfViewMode = 'canvas';
let resizeTimer = null;
let scrollSaveTimer = null;
let beelineObserver = null;
let renderGeneration = 0;
let lastScrollTop = 0;

// Bounded LRU caches for raw chapters & Bionic-transformed chapters
const rawChapterCache = new Map();
const bionicCache = new Map();
const MAX_CACHE_ENTRIES = 20;
const pdfPageTextCache = new Map();

const el = (id) => document.getElementById(id);
const haptic = (ms = 8) => { try { navigator.vibrate?.(ms); } catch {} };

function rejectWorkerPending(worker, reason) {
  for (const [id, entry] of pendingRpc.entries()) {
    if (entry.worker === worker) {
      pendingRpc.delete(id);
      entry.reject(reason);
    }
  }
}

function terminateWorkerSafe(worker) {
  if (!worker) return;
  rejectWorkerPending(worker, new Error('Worker terminated'));
  try { worker.terminate(); } catch {}
}

function spawnWasmWorker() {
  const w = new Worker('./worker.js', { type: 'module' });
  w.onmessage = (event) => {
    const { id, ok, result, error } = event.data;
    const entry = pendingRpc.get(id);
    if (!entry) return;
    pendingRpc.delete(id);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error));
  };
  w.onerror = (err) => {
    console.error('WASM Worker error:', err);
    rejectWorkerPending(w, new Error(err?.message || 'WASM Worker error'));
  };
  return w;
}

function callOnWorker(worker, type, payload = {}, transfer = []) {
  if (!worker) return callDirectWasm(type, payload);
  const id = ++rpcCounter;
  return new Promise((resolve, reject) => {
    pendingRpc.set(id, { resolve, reject, worker });
    worker.postMessage({ id, type, payload }, transfer);
  });
}

const binTextDecoder = new TextDecoder();

function decodeBookBinary(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  let offset = 0;

  function readStr() {
    const len = view.getUint32(offset, true);
    offset += 4;
    const str = binTextDecoder.decode(bytes.subarray(offset, offset + len));
    offset += len;
    return str;
  }

  const title = readStr();
  const author = readStr();
  const language = readStr();
  const format = readStr();
  const cover = readStr();
  const count = view.getUint32(offset, true);
  offset += 4;

  const chapters = new Array(count);
  for (let i = 0; i < count; i++) {
    chapters[i] = {
      id: readStr(),
      title: readStr(),
      html: readStr(),
    };
  }

  return {
    metadata: {
      title,
      author,
      language,
      format,
      cover_data_url: cover || null,
    },
    chapters,
  };
}

let directWasm = null;
let directSearchBookId = null;
let directSearchChaptersJson = null;

async function callDirectWasm(type, payload = {}) {
  if (!directWasm) {
    const mod = await import('./pkg/lumina_reader.js');
    await mod.default();
    directWasm = mod;
  }
  switch (type) {
    case 'init': return directWasm.engine_version();
    case 'memstats': return directWasm.wasm_memory_bytes();
    case 'detect': return directWasm.detect_book_format(payload.filename, new Uint8Array(payload.buffer));
    case 'parse_bin': return directWasm.parse_book_binary(payload.filename, new Uint8Array(payload.buffer)).buffer;
    case 'transform': {
      let html = payload.html || '';
      if (payload.chunking) html = directWasm.chunk_paragraphs_html(html, payload.maxSentences || 2);
      if (payload.dialogues) html = directWasm.highlight_dialogues_html(html);
      if (payload.anchors) html = directWasm.highlight_anchors_html(html);
      if (payload.bionic) html = directWasm.transform_bionic_html(html, payload.fixation, payload.saccade);
      return html;
    }
    case 'beeline':
      return directWasm.beeline_rgb_bytes(payload.lineIndices, payload.progresses, payload.palette, payload.darkMode);
    case 'analyze_note':
      return directWasm.analyze_note_json(payload.md || '');
    case 'set_search_book':
      directSearchBookId = payload.bookId || null;
      directSearchChaptersJson = payload.chaptersJson || null;
      return true;
    case 'clear_search_book':
      directSearchBookId = null;
      directSearchChaptersJson = null;
      return true;
    case 'search': {
      const chJson = payload.chaptersJson ?? (payload.bookId === directSearchBookId ? directSearchChaptersJson : null);
      if (!chJson) throw new Error('Индекс книги не загружен');
      return directWasm.search_book_json(chJson, payload.query);
    }
    default:
      throw new Error(`Unknown action: ${type}`);
  }
}

function callWorker(type, payload = {}, transfer = []) {
  if (!primaryWorker) return callDirectWasm(type, payload);
  return callOnWorker(primaryWorker, type, payload, transfer);
}

/**
 * Compresses heavy 1-4MB base64 covers from EPUB/FB2 into ~18KB WebP/JPEG thumbnails (300x450).
 */
async function compressCoverThumbnail(dataUrl) {
  if (!dataUrl || dataUrl.length < 32_000) return dataUrl;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const maxW = 300;
        const maxH = 450;
        const scale = Math.min(1, maxW / img.width, maxH / img.height);
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const webp = canvas.toDataURL('image/webp', 0.78);
        if (webp.startsWith('data:image/webp')) resolve(webp);
        else resolve(canvas.toDataURL('image/jpeg', 0.78));
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

async function bootstrap() {
  registerServiceWorker();
  await initPrefs();
  bindEvents();
  updateOnlineStatus();

  // Request persistent storage so Safari/Chrome/Firefox do not auto-evict offline books
  navigator.storage?.persist?.().catch(() => {});

  // First Paint optimization: render library shelf immediately in parallel with WASM init
  const uiReady = Promise.all([refreshLibraryState(), renderLinkedFolders()]);

  const wasmInit = (async () => {
    try {
      primaryWorker = spawnWasmWorker();
      const version = await Promise.race([
        callWorker('init'),
        new Promise((_, rej) => setTimeout(() => rej(new Error('Worker timeout')), 4000)),
      ]);
      wasmReady = true;
      el('engine-status').textContent = version;
    } catch (workerErr) {
      console.warn('Module Worker unavailable, falling back to direct WASM:', workerErr);
      if (primaryWorker) {
        try { primaryWorker.terminate(); } catch {}
        primaryWorker = null;
      }
      try {
        const version = await callDirectWasm('init');
        wasmReady = true;
        el('engine-status').textContent = `${version} (Compat)`;
      } catch (err) {
        console.error('WASM init failed:', err);
        el('engine-status').textContent = 'Ошибка загрузки WASM (запустите сборку)';
        showToast('WASM-модуль не найден. Задеплойте через GitHub Actions.');
      }
    }
  })();

  await Promise.all([uiReady, wasmInit]);
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW:', e));
  }
}

function updateOnlineStatus() {
  const pill = el('offline-pill');
  if (pill) pill.textContent = navigator.onLine ? 'Офлайн готов' : 'Офлайн-режим';
}

async function initPrefs() {
  const saved = await loadSettings().catch(() => null);
  if (saved) {
    prefs = { ...DEFAULT_PREFS, ...saved };
  } else if (window.innerWidth <= 420) {
    prefs.fontSize = 17;
    prefs.lineHeight = 1.65;
  }
  applyPrefsToUI();
}

function isHexDark(hex) {
  const h = String(hex || '#ffffff').replace('#', '');
  if (h.length !== 6) return false;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) < 135;
}
function getEffectiveTheme() {
  if (prefs.autoTheme) {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'slate' : 'paper';
  }
  return prefs.theme || 'paper';
}
function isEffectiveDarkMode() {
  const t = getEffectiveTheme();
  if (t === 'custom') return isHexDark(prefs.customBg);
  return DARK_THEMES.has(t);
}

function isEditableTarget(target) {
  if (!target) return false;
  const tag = (target.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable);
}

function syncV31Controls() {
  if (el('range-para-gap')) el('range-para-gap').value = prefs.paraGap ?? 1.05;
  if (el('val-para-gap')) el('val-para-gap').textContent = `${Number(prefs.paraGap ?? 1.05).toFixed(2)}em`;
  if (el('range-letter-sp')) el('range-letter-sp').value = prefs.letterSpacing ?? 0;
  if (el('val-letter-sp')) el('val-letter-sp').textContent = `${Number(prefs.letterSpacing ?? 0).toFixed(1)}px`;
  if (el('toggle-spotlight')) el('toggle-spotlight').checked = Boolean(prefs.spotlight);
  if (el('toggle-dialogues')) el('toggle-dialogues').checked = Boolean(prefs.dialogues);
  if (el('toggle-autoscroll')) el('toggle-autoscroll').checked = Boolean(prefs.autoScroll);
  if (el('autoscroll-options')) el('autoscroll-options').classList.toggle('hidden', !prefs.autoScroll);
  if (el('range-autoscroll-speed')) el('range-autoscroll-speed').value = prefs.autoScrollSpeed ?? 45;
  if (el('val-autoscroll-speed')) el('val-autoscroll-speed').textContent = `${prefs.autoScrollSpeed ?? 45} px/с`;
}

function applyPrefsToUI() {
  const effTheme = getEffectiveTheme();
  document.documentElement.dataset.theme = effTheme;
  const rootStyle = document.documentElement.style;
  if (effTheme === 'custom') {
    rootStyle.setProperty('--bg', prefs.customBg || '#FAF7F0');
    rootStyle.setProperty('--surface', prefs.customBg || '#FAF7F0');
    rootStyle.setProperty('--surface-elevated', prefs.customBg || '#FAF7F0');
    rootStyle.setProperty('--text', prefs.customText || '#24211D');
  } else {
    rootStyle.removeProperty('--bg');
    rootStyle.removeProperty('--surface');
    rootStyle.removeProperty('--surface-elevated');
    rootStyle.removeProperty('--text');
  }
  const acc = ACCENT_PALETTES[prefs.accent] || ACCENT_PALETTES.blue;
  rootStyle.setProperty('--accent', acc.main);
  rootStyle.setProperty('--accent-soft', acc.soft);
  const metaTheme = el('meta-theme-color');
  if (metaTheme) metaTheme.setAttribute('content', effTheme === 'custom' ? (prefs.customBg || '#FAF7F0') : (THEME_META_COLORS[effTheme] || '#FBFBFD'));
  const metaApple = el('meta-apple-status');
  if (metaApple) metaApple.setAttribute('content', isEffectiveDarkMode() ? 'black-translucent' : 'default');
  syncV31Controls();
  el('paper-grain-overlay')?.classList.toggle('hidden', !prefs.paperGrain);
  if (el('toggle-auto-theme')) el('toggle-auto-theme').checked = Boolean(prefs.autoTheme);
  if (el('toggle-paper-grain')) el('toggle-paper-grain').checked = Boolean(prefs.paperGrain);
  el('custom-theme-pickers')?.classList.toggle('hidden', effTheme !== 'custom');
  if (el('picker-custom-bg')) el('picker-custom-bg').value = prefs.customBg || '#FAF7F0';
  if (el('picker-custom-text')) el('picker-custom-text').value = prefs.customText || '#24211D';
  document.querySelectorAll('#accent-color-group button').forEach((b) =>
    b.classList.toggle('active', b.dataset.accent === (prefs.accent || 'blue'))
  );
  if (el('range-tts-rate')) el('range-tts-rate').value = prefs.ttsRate ?? 1.0;
  if (el('val-tts-rate')) el('val-tts-rate').textContent = `${Number(prefs.ttsRate ?? 1.0).toFixed(1)}x`;
  if (el('toggle-wakelock')) el('toggle-wakelock').checked = Boolean(prefs.wakeLock);

  document.documentElement.style.setProperty('--reader-font', FONT_STACKS[prefs.font] || FONT_STACKS.literata);
  document.documentElement.style.setProperty('--reader-size', `${prefs.fontSize}px`);
  document.documentElement.style.setProperty('--reader-lh', String(prefs.lineHeight));
  document.documentElement.style.setProperty('--reader-width', `${prefs.maxWidth}px`);
  document.documentElement.style.setProperty('--reader-align', prefs.align || 'left');

  const isDyslexic = prefs.font === 'dyslexic';
  const customLs = Number(prefs.letterSpacing || 0);
  document.documentElement.style.setProperty('--reader-letter-spacing', customLs > 0 ? `${customLs}px` : (isDyslexic ? '0.04em' : 'normal'));
  document.documentElement.style.setProperty('--reader-para-gap', `${prefs.paraGap ?? 1.05}em`);
  const customWs = Number(prefs.wordSpacing || 0);
  document.documentElement.style.setProperty('--reader-word-spacing', customWs > 0 ? `${customWs}em` : (isDyslexic ? '0.14em' : 'normal'));
  if (el('range-word-sp')) el('range-word-sp').value = customWs;
  if (el('val-word-sp')) el('val-word-sp').textContent = `${customWs.toFixed(2)}em`;
  if (el('toggle-anchors')) el('toggle-anchors').checked = Boolean(prefs.anchors);
  if (el('toggle-anti-zoneout')) el('toggle-anti-zoneout').checked = Boolean(prefs.antiZoneOut);
  el('btn-quick-focus')?.classList.toggle('active', prefs.activePreset === 'trance' || prefs.activePreset === 'deep' || prefs.activePreset === 'flow');
  const presetLabels = { trance: 'Магнитный транс', deep: 'Сложный текст', flow: 'Турбо-поток', night: 'Антистресс', classic: 'Классика', custom: 'Свой' };
  if (el('toggle-blur-reveal')) el('toggle-blur-reveal').checked = Boolean(prefs.blurReveal);
  if (el('toggle-tactile-audio')) el('toggle-tactile-audio').checked = Boolean(prefs.tactileAudio);
  el('cinema-vignette')?.classList.toggle('hidden', !(currentBookMeta && (prefs.activePreset === 'trance' || prefs.blurReveal)));
  if (el('active-preset-badge')) el('active-preset-badge').textContent = presetLabels[prefs.activePreset || 'custom'] || 'Свой';
  document.querySelectorAll('#adhd-preset-group button').forEach((b) =>
    b.classList.toggle('active', b.dataset.preset === prefs.activePreset)
  );

  const dimAlpha = Math.max(0, Math.min(0.6, (100 - (prefs.brightness ?? 100)) / 100));
  const warmAlpha = Math.max(0, Math.min(0.45, ((prefs.warmth ?? 0) / 100) * 0.7));
  el('dim-overlay').style.opacity = String(dimAlpha);
  el('warm-overlay').style.opacity = String(warmAlpha);

  el('range-brightness').value = prefs.brightness ?? 100;
  el('val-brightness').textContent = `${prefs.brightness ?? 100}%`;
  el('range-warmth').value = prefs.warmth ?? 0;
  el('val-warmth').textContent = `${prefs.warmth ?? 0}%`;
  el('toggle-tapzones').checked = prefs.tapZones !== false;

  const contentEl = el('reader-content');
  if (contentEl) {
    contentEl.classList.toggle('two-columns', Number(prefs.columns) === 2 && window.innerWidth > 680);
    contentEl.classList.toggle('beeline-active', Boolean(prefs.beelineEnabled));
    contentEl.classList.toggle('spotlight-on', Boolean(prefs.spotlight));
    contentEl.classList.toggle('dialogues-on', Boolean(prefs.dialogues));
  }

  el('book-grid').classList.toggle('list-view', prefs.shelfView === 'list');
  document.querySelectorAll('#shelf-view-switch button').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === (prefs.shelfView || 'grid'))
  );
  if (el('sort-select')) el('sort-select').value = prefs.sortBy || 'recent';

  el('range-font-size').value = prefs.fontSize;
  el('val-font-size').textContent = `${prefs.fontSize}px`;
  el('range-line-height').value = prefs.lineHeight;
  el('val-line-height').textContent = Number(prefs.lineHeight).toFixed(2);
  el('range-max-width').value = prefs.maxWidth;
  el('val-max-width').textContent = `${prefs.maxWidth}px`;

  el('toggle-bionic').checked = prefs.bionicEnabled;
  el('range-bionic-fixation').value = prefs.bionicFixation;
  el('val-bionic-fixation').textContent = `${prefs.bionicFixation}%`;
  el('bionic-options').classList.toggle('hidden', !prefs.bionicEnabled);

  el('toggle-beeline').checked = prefs.beelineEnabled;
  el('beeline-options').classList.toggle('hidden', !prefs.beelineEnabled);

  el('btn-quick-bionic').classList.toggle('active', prefs.bionicEnabled);
  el('btn-quick-beeline').classList.toggle('active', prefs.beelineEnabled);

  document.querySelectorAll('.theme-swatch').forEach((b) =>
    b.classList.toggle('active', b.dataset.theme === prefs.theme)
  );
  document.querySelectorAll('#font-family-group button').forEach((b) =>
    b.classList.toggle('active', b.dataset.font === prefs.font)
  );
  document.querySelectorAll('#align-group button').forEach((b) =>
    b.classList.toggle('active', b.dataset.align === prefs.align)
  );
  document.querySelectorAll('#columns-group button').forEach((b) =>
    b.classList.toggle('active', Number(b.dataset.cols) === Number(prefs.columns))
  );
  document.querySelectorAll('#bionic-saccade-group button').forEach((b) =>
    b.classList.toggle('active', Number(b.dataset.saccade) === prefs.bionicSaccade)
  );
  document.querySelectorAll('#beeline-palette-group button').forEach((b) =>
    b.classList.toggle('active', b.dataset.palette === prefs.beelinePalette)
  );

  // ADHD Focus Suite UI sync
  const rulerToggle = el('toggle-focus-ruler');
  if (rulerToggle) {
    rulerToggle.checked = Boolean(prefs.focusRuler);
    el('focus-ruler-options').classList.toggle('hidden', !prefs.focusRuler);
    el('range-ruler-height').value = prefs.rulerHeight ?? 110;
    el('val-ruler-height').textContent = `${prefs.rulerHeight ?? 110}px`;
    el('range-ruler-opacity').value = prefs.rulerOpacity ?? 58;
    el('val-ruler-opacity').textContent = `${prefs.rulerOpacity ?? 58}%`;
    el('toggle-chunking').checked = Boolean(prefs.chunking);
    el('range-noise-vol').value = prefs.noiseVol ?? 35;
    el('val-noise-vol').textContent = `${prefs.noiseVol ?? 35}%`;
    el('noise-volume-wrap').classList.toggle('hidden', (prefs.noiseMode || 'off') === 'off');
    document.querySelectorAll('#noise-mode-group button').forEach((b) =>
      b.classList.toggle('active', b.dataset.noise === (prefs.noiseMode || 'off'))
    );
    el('range-rsvp-wpm').value = prefs.rsvpWpm ?? 300;
    el('val-rsvp-wpm').textContent = `${prefs.rsvpWpm ?? 300} сл/м`;
    updateFocusRulerPosition();
  }
}

let prefsSaveTimer = null;
let beelineRelayoutTimer = null;
let cachedMaxScroll = 1;
let scrollRafPending = false;

function refreshCachedMaxScroll() {
  const scrollEl = el('reader-scroll');
  if (scrollEl) {
    cachedMaxScroll = Math.max(1, scrollEl.scrollHeight - scrollEl.clientHeight);
  }
}

function schedulePrefsSave() {
  clearTimeout(prefsSaveTimer);
  prefsSaveTimer = setTimeout(() => {
    prefsSaveTimer = null;
    saveSettings(prefs).catch(() => {});
  }, 240);
}

function flushPendingSaves() {
  if (prefsSaveTimer) {
    clearTimeout(prefsSaveTimer);
    prefsSaveTimer = null;
    saveSettings(prefs).catch(() => {});
  }
  if (scrollSaveTimer && currentBookMeta) {
    clearTimeout(scrollSaveTimer);
    scrollSaveTimer = null;
    const scrollEl = el('reader-scroll');
    if (scrollEl) {
      refreshCachedMaxScroll();
      currentBookMeta.lastScrollRatio = Math.max(0, Math.min(1, scrollEl.scrollTop / cachedMaxScroll));
      currentBookMeta.lastOpened = Date.now();
      const ch = computeUpcomingCliffhanger(currentBookMeta.lastScrollRatio);
      if (ch) currentBookMeta.cliffhanger = ch;
      saveGhostPaceIfBetter();
      updateBookMeta(currentBookMeta).catch(() => {});
    }
  }
}

function scheduleBeeLineRelayout() {
  if (currentBookMeta && prefs.beelineEnabled && !isPdfCanvasActive()) {
    clearTimeout(beelineRelayoutTimer);
    beelineRelayoutTimer = setTimeout(() => {
      refreshCachedMaxScroll();
      setupLazyBeeLineObserver(true);
    }, 140);
  }
}

function persistPrefs(rerender = false, relayoutBeeline = false) {
  applyPrefsToUI();
  schedulePrefsSave();

  if (rerender && currentBookMeta) {
    renderCurrentChapter(true);
  } else if (relayoutBeeline) {
    scheduleBeeLineRelayout();
  }
}

function setChromeHidden(hidden) {
  el('reader-view').classList.toggle('chrome-hidden', hidden);
}

function bindEvents() {
  window.addEventListener('online', updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);

  const fileInput = el('file-input');
  const folderFallback = el('folder-input-fallback');
  const dropZone = el('drop-zone');

  fileInput.addEventListener('change', (e) => {
    if (e.target.files?.length) importFilesBatch(Array.from(e.target.files), true);
    e.target.value = '';
  });

  folderFallback.addEventListener('change', (e) => {
    if (e.target.files?.length) {
      const supported = Array.from(e.target.files).filter((f) => SUPPORTED_EXT_RE.test(f.name));
      if (!supported.length) showToast('В папке не найдено поддерживаемых книг');
      else importFilesBatch(supported, false);
    }
    e.target.value = '';
  });

  el('btn-scan-folder').addEventListener('click', pickAndScanFolder);
  el('btn-rescan-all').addEventListener('click', rescanAllLinkedFolders);
  el('btn-cancel-import').addEventListener('click', () => {
    cancelImportFlag = true;
    showToast('Остановка импорта…');
  });

  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('drag-over'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    const files = await extractDroppedFiles(e.dataTransfer);
    if (files.length) importFilesBatch(files, files.length === 1);
  });

  document.querySelectorAll('#shelf-view-switch button').forEach((btn) => {
    btn.addEventListener('click', () => {
      prefs.shelfView = btn.dataset.view;
      persistPrefs(false, false);
    });
  });

  let libSearchTimer = null;
  el('search-input').addEventListener('input', (e) => {
    searchQuery = e.target.value.trim().toLowerCase();
    clearTimeout(libSearchTimer);
    libSearchTimer = setTimeout(renderLibraryGrid, 120);
  });
  el('sort-select')?.addEventListener('change', (e) => {
    prefs.sortBy = e.target.value || 'recent';
    schedulePrefsSave();
    renderLibraryGrid();
  });
  document.querySelectorAll('#format-filter-group button').forEach((btn) => {
    btn.addEventListener('click', () => {
      formatFilter = btn.dataset.fmt;
      document.querySelectorAll('#format-filter-group button').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      renderLibraryGrid();
    });
  });

  el('btn-toggle-select').addEventListener('click', () => {
    selectMode = !selectMode;
    selectedIds.clear();
    updateSelectionUI();
    renderLibraryGrid();
  });

  el('btn-delete-selected').addEventListener('click', async () => {
    const ids = Array.from(selectedIds);
    if (!ids.length) return;
    await deleteBooksByIds(ids);
    selectedIds.clear();
    selectMode = false;
    updateSelectionUI();
    await refreshLibraryState();
    showToast(`Удалено книг: ${ids.length}`);
  });

  el('btn-clear-library').addEventListener('click', async () => {
    if (!allBooksCache.length) return;
    if (!confirm(`Удалить все книги из библиотеки (${allBooksCache.length})?`)) return;
    await clearAllBooks();
    selectedIds.clear();
    selectMode = false;
    updateSelectionUI();
    await refreshLibraryState();
    showToast('Библиотека очищена');
  });

  el('btn-back').addEventListener('click', closeReader);
  el('btn-toc').addEventListener('click', () => openOverlay('toc-drawer'));
  el('btn-close-toc').addEventListener('click', closeOverlays);
  el('btn-settings').addEventListener('click', () => openOverlay('settings-sheet'));
  el('btn-close-settings').addEventListener('click', closeOverlays);
  el('backdrop').addEventListener('click', closeOverlays);

  el('btn-prev-chapter').addEventListener('click', () => { haptic(8); goToChapter(currentChapterIdx - 1); });
  el('btn-next-chapter').addEventListener('click', () => { haptic(8); goToChapter(currentChapterIdx + 1); });
  el('chapter-slider').addEventListener('input', (e) => goToChapter(Number(e.target.value)));

  el('btn-quick-bionic').addEventListener('click', () => {
    haptic(6);
    prefs.bionicEnabled = !prefs.bionicEnabled;
    persistPrefs(true);
    showToast(prefs.bionicEnabled ? 'Bionic Reading включён' : 'Bionic Reading выключен');
  });

  el('btn-quick-beeline').addEventListener('click', () => {
    haptic(6);
    prefs.beelineEnabled = !prefs.beelineEnabled;
    persistPrefs(true);
    showToast(prefs.beelineEnabled ? 'BeeLine Reading включён' : 'BeeLine Reading выключен');
  });

  el('btn-pdf-canvas').addEventListener('click', () => {
    pdfViewMode = 'canvas';
    prefs.pdfViewMode = 'canvas';
    schedulePrefsSave();
    el('btn-pdf-canvas').classList.add('active');
    el('btn-pdf-reflow').classList.remove('active');
    renderCurrentChapter();
  });
  el('btn-pdf-reflow').addEventListener('click', () => {
    pdfViewMode = 'reflow';
    prefs.pdfViewMode = 'reflow';
    schedulePrefsSave();
    el('btn-pdf-reflow').classList.add('active');
    el('btn-pdf-canvas').classList.remove('active');
    renderCurrentChapter();
  });

  el('range-brightness').addEventListener('input', (e) => {
    prefs.brightness = Number(e.target.value);
    el('val-brightness').textContent = `${prefs.brightness}%`;
    el('dim-overlay').style.opacity = String(Math.max(0, Math.min(0.6, (100 - prefs.brightness) / 100)));
    schedulePrefsSave();
  });
  el('range-warmth').addEventListener('input', (e) => {
    prefs.warmth = Number(e.target.value);
    el('val-warmth').textContent = `${prefs.warmth}%`;
    el('warm-overlay').style.opacity = String(Math.max(0, Math.min(0.45, (prefs.warmth / 100) * 0.7)));
    schedulePrefsSave();
  });
  el('toggle-tapzones').addEventListener('change', (e) => {
    prefs.tapZones = e.target.checked;
    if (!prefs.tapZones) setChromeHidden(false);
    persistPrefs(false, false);
  });

  document.querySelectorAll('.theme-swatch').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.theme = btn.dataset.theme; persistPrefs(false, true); });
  });
  document.querySelectorAll('#font-family-group button').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.font = btn.dataset.font; persistPrefs(false, true); });
  });
  document.querySelectorAll('#align-group button').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.align = btn.dataset.align; persistPrefs(false, true); });
  });
  document.querySelectorAll('#columns-group button').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.columns = Number(btn.dataset.cols); persistPrefs(false, true); });
  });

  el('range-font-size').addEventListener('input', (e) => {
    prefs.fontSize = Number(e.target.value);
    el('val-font-size').textContent = `${prefs.fontSize}px`;
    document.documentElement.style.setProperty('--reader-size', `${prefs.fontSize}px`);
    schedulePrefsSave();
    scheduleBeeLineRelayout();
  });
  el('range-line-height').addEventListener('input', (e) => {
    prefs.lineHeight = Number(e.target.value);
    el('val-line-height').textContent = Number(prefs.lineHeight).toFixed(2);
    document.documentElement.style.setProperty('--reader-lh', String(prefs.lineHeight));
    schedulePrefsSave();
    scheduleBeeLineRelayout();
  });
  el('range-max-width').addEventListener('input', (e) => {
    prefs.maxWidth = Number(e.target.value);
    el('val-max-width').textContent = `${prefs.maxWidth}px`;
    document.documentElement.style.setProperty('--reader-width', `${prefs.maxWidth}px`);
    schedulePrefsSave();
    scheduleBeeLineRelayout();
  });

  el('toggle-bionic').addEventListener('change', (e) => { prefs.bionicEnabled = e.target.checked; persistPrefs(true); });
  el('range-bionic-fixation').addEventListener('input', (e) => { prefs.bionicFixation = Number(e.target.value); persistPrefs(true); });
  document.querySelectorAll('#bionic-saccade-group button').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.bionicSaccade = Number(btn.dataset.saccade); persistPrefs(true); });
  });

  el('toggle-beeline').addEventListener('change', (e) => { prefs.beelineEnabled = e.target.checked; persistPrefs(true); });
  document.querySelectorAll('#beeline-palette-group button').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.beelinePalette = btn.dataset.palette; persistPrefs(false, true); });
  });

  const scrollEl = el('reader-scroll');
  scrollEl.addEventListener('scroll', () => {
    if (!currentBookMeta || scrollRafPending) return;
    scrollRafPending = true;
    requestAnimationFrame(() => {
      scrollRafPending = false;
      if (!currentBookMeta) return;
      const st = scrollEl.scrollTop;
      const ratio = Math.max(0, Math.min(1, st / cachedMaxScroll));
      updateMicroProgress(ratio);
      checkAntiZoneOutMilestone(ratio);

      if (prefs.tapZones !== false) {
        if (st > lastScrollTop + 24 && st > 72) setChromeHidden(true);
        else if (st < 24) setChromeHidden(false);
      }
      lastScrollTop = st;

      clearTimeout(scrollSaveTimer);
      scrollSaveTimer = setTimeout(() => {
        if (!currentBookMeta) return;
        currentBookMeta.lastScrollRatio = ratio;
        currentBookMeta.lastOpened = Date.now();
        updateBookMeta(currentBookMeta).catch(() => {});
      }, 420);
    });
  }, { passive: true });

  scrollEl.addEventListener('click', (e) => {
    if (!currentBookMeta || prefs.tapZones === false) return;
    if (e.target.closest('a, button, input')) return;
    if (window.getSelection && window.getSelection().toString().length > 0) return;

    const x = e.clientX / window.innerWidth;
    if (x < 0.22) {
      if (scrollEl.scrollTop <= 8) { haptic(8); goToChapter(currentChapterIdx - 1); }
      else scrollEl.scrollBy({ top: -Math.round(scrollEl.clientHeight * 0.84), behavior: 'smooth' });
    } else if (x > 0.78) {
      const atBottom = scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 16;
      if (atBottom) { haptic(8); goToChapter(currentChapterIdx + 1); }
      else scrollEl.scrollBy({ top: Math.round(scrollEl.clientHeight * 0.84), behavior: 'smooth' });
    } else {
      setChromeHidden(!el('reader-view').classList.contains('chrome-hidden'));
    }
  });

  let touchStartX = 0;
  let touchStartY = 0;
  scrollEl.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) {
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    }
  }, { passive: true });
  scrollEl.addEventListener('touchend', (e) => {
    if (!currentBookMeta || e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = e.changedTouches[0].clientY - touchStartY;
    if (Math.abs(dx) > 85 && Math.abs(dx) > Math.abs(dy) * 1.8) {
      haptic(10);
      if (dx < 0) goToChapter(currentChapterIdx + 1);
      else goToChapter(currentChapterIdx - 1);
    }
  }, { passive: true });

  let sheetStartY = 0;
  [el('sheet-header'), el('sheet-drag-handle')].forEach((node) => {
    if (!node) return;
    node.addEventListener('touchstart', (e) => {
      if (e.touches.length === 1) sheetStartY = e.touches[0].clientY;
    }, { passive: true });
    node.addEventListener('touchend', (e) => {
      if (e.changedTouches.length === 1 && e.changedTouches[0].clientY - sheetStartY > 55) closeOverlays();
    }, { passive: true });
  });

  window.addEventListener('keydown', (e) => {
    if (!currentBookMeta) return;
    if (e.key === 'Escape') {
      closeSearchModal();
      closeRsvpModal();
      closeSwipeFeed();
      closeOverlays();
      hideSelectionPopover();
      hideCheckpointCard();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      openSearchModal();
      return;
    }
    if (isEditableTarget(e.target)) return;
    if (e.key === 'ArrowRight') goToChapter(currentChapterIdx + 1);
    if (e.key === 'ArrowLeft') goToChapter(currentChapterIdx - 1);
    if ((e.key === '+' || e.key === '=') && !e.metaKey && !e.ctrlKey) {
      prefs.fontSize = Math.min(34, (prefs.fontSize || 19) + 1);
      persistPrefs(false, true);
    }
    if (e.key === '-' && !e.metaKey && !e.ctrlKey) {
      prefs.fontSize = Math.max(13, (prefs.fontSize || 19) - 1);
      persistPrefs(false, true);
    }
    if (e.key.toLowerCase() === 'b' && !e.metaKey && !e.ctrlKey) { prefs.bionicEnabled = !prefs.bionicEnabled; persistPrefs(true); }
    if (e.key.toLowerCase() === 'l' && !e.metaKey && !e.ctrlKey) { prefs.beelineEnabled = !prefs.beelineEnabled; persistPrefs(true); }
    if (e.key.toLowerCase() === 't' && !e.metaKey && !e.ctrlKey) openOverlay('toc-drawer');
    if (e.key.toLowerCase() === 'g' && !e.metaKey && !e.ctrlKey) toggleQuickDeepFocus();
    if (prefs.spotlight && !isPdfCanvasActive()) {
      if ((e.key === 'ArrowDown' || e.key.toLowerCase() === 'j') && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        stepSpotlight(1);
      } else if ((e.key === 'ArrowUp' || e.key.toLowerCase() === 'k') && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        stepSpotlight(-1);
      }
    }
  });

  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const contentEl = el('reader-content');
      if (contentEl) {
        contentEl.classList.toggle('two-columns', Number(prefs.columns) === 2 && window.innerWidth > 680);
      }
      if (!currentBookMeta) return;
      refreshCachedMaxScroll();
      if (isPdfCanvasActive()) renderPdfPageCanvas(currentChapterIdx + 1);
      else if (prefs.beelineEnabled) setupLazyBeeLineObserver(true);
    }, 150);
  });

  window.addEventListener('pagehide', flushPendingSaves);
}

function updateMicroProgress(chapterScrollRatio = 0) {
  if (!currentBookToc) return;
  const total = Math.max(1, currentBookToc.chaptersMeta.length);
  const overall = ((currentChapterIdx + chapterScrollRatio) / total) * 100;
  el('micro-progress-fill').style.width = `${Math.max(1, Math.min(100, overall))}%`;
  updateGhostPacerUI(chapterScrollRatio, total);
  const progText = el('reader-progress-text');
  if (progText) {
    if (currentChapterWordCount > 40 && !isPdfCanvasActive()) {
      const remWords = Math.max(0, Math.round(currentChapterWordCount * (1 - chapterScrollRatio)));
      const remMins = Math.max(1, Math.ceil(remWords / 220));
      progText.textContent = `${currentChapterIdx + 1}/${total} · ~${remMins}м`;
    } else {
      progText.textContent = `${currentChapterIdx + 1} / ${total}`;
    }
  }
}

// ==================== FOLDER SCANNING & ON-DEMAND BURST WORKERS ====================

async function pickAndScanFolder() {
  if ('showDirectoryPicker' in window) {
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
      const folderId = `dir_${dirHandle.name}_${Date.now()}`;
      await saveLinkedFolder({ id: folderId, name: dirHandle.name, handle: dirHandle });
      await renderLinkedFolders();
      await scanDirectoryHandle(dirHandle);
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
      console.warn('DirectoryPicker fallback:', err);
    }
  }
  el('folder-input-fallback').click();
}

async function scanDirectoryHandle(dirHandle) {
  const files = [];
  async function walk(handle) {
    for await (const entry of handle.values()) {
      if (entry.kind === 'file') {
        if (SUPPORTED_EXT_RE.test(entry.name)) files.push(await entry.getFile());
      } else if (entry.kind === 'directory') {
        await walk(entry);
      }
    }
  }
  showToast(`Сканирование «${dirHandle.name}»…`);
  await walk(dirHandle);
  if (!files.length) {
    showToast(`В папке «${dirHandle.name}» книг не найдено`);
    return;
  }
  await importFilesBatch(files, false);
}

async function rescanAllLinkedFolders() {
  const folders = await getLinkedFolders();
  if (!folders.length) return;
  for (const f of folders) {
    try {
      const perm = await f.handle.requestPermission({ mode: 'read' });
      if (perm === 'granted') await scanDirectoryHandle(f.handle);
    } catch (err) {
      console.warn('Folder rescan failed:', f.name, err);
    }
  }
}

async function renderLinkedFolders() {
  const folders = await getLinkedFolders();
  const bar = el('linked-folders-bar');
  const list = el('linked-folders-list');
  if (!folders.length) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  list.innerHTML = '';
  folders.forEach((folder) => {
    const chip = document.createElement('span');
    chip.className = 'folder-chip';
    chip.innerHTML = `📁 ${escapeHtmlJs(folder.name)} <button title="Отвязать папку" aria-label="Отвязать">✕</button>`;
    chip.querySelector('button').addEventListener('click', async () => {
      await deleteLinkedFolder(folder.id);
      await renderLinkedFolders();
    });
    list.appendChild(chip);
  });
}

async function extractDroppedFiles(dataTransfer) {
  const files = [];
  if (dataTransfer.items) {
    const entries = [];
    for (const item of dataTransfer.items) {
      const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
      if (entry) entries.push(entry);
      else if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f && SUPPORTED_EXT_RE.test(f.name)) files.push(f);
      }
    }
    async function walkEntry(entry) {
      if (entry.isFile) {
        const file = await new Promise((res) => entry.file(res, () => res(null)));
        if (file && SUPPORTED_EXT_RE.test(file.name)) files.push(file);
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const batch = await new Promise((res) => reader.readEntries(res, () => res([])));
        for (const child of batch) await walkEntry(child);
      }
    }
    for (const e of entries) await walkEntry(e);
  } else if (dataTransfer.files) {
    for (const f of dataTransfer.files) {
      if (SUPPORTED_EXT_RE.test(f.name)) files.push(f);
    }
  }
  return files;
}

/**
 * Elastic On-Demand Worker Pool:
 * Spawns extra Rust/WASM workers only when importing 2+ books, then terminates them immediately
 * after import to keep idle mobile RAM footprint minimal.
 */
async function importFilesBatch(files, autoOpenSingle = false) {
  if (!wasmReady) {
    showToast('WASM ещё не инициализирован');
    return;
  }

  const existingSigs = new Set(allBooksCache.map((b) => b.fileSig).filter(Boolean));
  const queue = files.filter((f) => !existingSigs.has(`${f.name}|${f.size}|${f.lastModified}`));

  if (!queue.length) {
    showToast('Все книги из этой папки уже добавлены');
    return;
  }

  cancelImportFlag = false;
  const total = queue.length;
  let done = 0;
  let added = 0;
  let lastOpenedMeta = null;

  const progressBox = el('import-progress');
  const progressText = el('import-progress-text');
  const barFill = el('import-bar-fill');
  if (total > 1) {
    progressBox.classList.remove('hidden');
    barFill.style.width = '0%';
  }

  const isMobileUa = /iPad|iPhone|iPod|Android/i.test(navigator.userAgent);
  const maxPool = primaryWorker ? (isMobileUa ? 2 : Math.min(navigator.hardwareConcurrency || 2, 4)) : 1;
  const desiredWorkers = Math.min(maxPool, total);
  const burstWorkers = [];
  for (let i = 1; i < desiredWorkers; i++) {
    burstWorkers.push(spawnWasmWorker());
  }
  const activeWorkers = primaryWorker ? [primaryWorker, ...burstWorkers] : [null];
  let nextIdx = 0;

  async function runWorkerSlot(worker) {
    while (nextIdx < total && !cancelImportFlag) {
      const file = queue[nextIdx++];
      try {
        if (total > 1) progressText.textContent = `Импорт: ${done + 1} / ${total} — ${file.name}`;
        else showToast(`Обработка ${file.name}…`);

        const buffer = await file.arrayBuffer();
        const headSlice = buffer.slice(0, Math.min(512, buffer.byteLength));
        const format = await callOnWorker(worker, 'detect', { filename: file.name, buffer: headSlice }, [headSlice]);

        let metadata;
        let chapters;
        let rawPdfBytes = null;

        if (format === 'pdf') {
          rawPdfBytes = buffer;
          const pdfInfo = await inspectPdfLazy(file.name, new Uint8Array(buffer));
          metadata = pdfInfo.metadata;
          chapters = pdfInfo.chapters;
        } else {
          const binBuf = await callOnWorker(worker, 'parse_bin', { filename: file.name, buffer }, [buffer]);
          const parsed = decodeBookBinary(binBuf);
          metadata = parsed.metadata;
          chapters = parsed.chapters;
        }

        if (metadata.cover_data_url) {
          metadata.cover_data_url = await compressCoverThumbnail(metadata.cover_data_url);
        }

        const id = `book_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const metaRecord = {
          id,
          filename: file.name,
          fileSig: `${file.name}|${file.size}|${file.lastModified}`,
          metadata,
          chapterCount: chapters.length,
          lastChapter: 0,
          lastScrollRatio: 0,
          lastOpened: Date.now(),
        };
        await saveBookOptimized(metaRecord, chapters, rawPdfBytes);
        lastOpenedMeta = metaRecord;
        added++;
      } catch (err) {
        console.warn('Skip file:', file.name, err);
      } finally {
        done++;
        if (total > 1) barFill.style.width = `${Math.round((done / total) * 100)}%`;
      }
    }
  }

  try {
    await Promise.all(activeWorkers.map((w) => runWorkerSlot(w)));
  } finally {
    // Release burst workers immediately to reclaim RAM
    burstWorkers.forEach((w) => terminateWorkerSafe(w));
    progressBox.classList.add('hidden');
  }

  await refreshLibraryState();

  if (added > 0) {
    showToast(added === 1 ? `Добавлено: ${lastOpenedMeta.metadata.title}` : `Добавлено новых книг: ${added}`);
  }
  if (autoOpenSingle && added === 1 && lastOpenedMeta) {
    await openReader(lastOpenedMeta);
  }
}

// ==================== LIBRARY UI ====================

async function refreshLibraryState() {
  const books = await getAllBookMeta();
  for (const b of books) {
    b._searchKey = `${b.metadata?.title || ''} ${b.metadata?.author || ''} ${b.filename || ''}`.toLowerCase();
  }
  allBooksCache = books;
  refreshDueCardsBadge().catch(() => {});
  renderContinueCard();
  renderLibraryGrid();
}

function calcBookPercent(book) {
  const total = Math.max(1, book.chapterCount || 1);
  const ch = book.lastChapter || 0;
  const sub = book.lastScrollRatio || 0;
  return Math.min(100, Math.round(((ch + sub) / total) * 100));
}

function renderContinueCard() {
  const card = el('continue-card');
  if (!allBooksCache.length) { card.classList.add('hidden'); return; }
  const latest = allBooksCache[0];
  const pct = calcBookPercent(latest);
  card.classList.remove('hidden');
  card.innerHTML = `
    <div class="continue-thumb">
      ${latest.metadata.cover_data_url
        ? `<img src="${escapeHtmlJs(latest.metadata.cover_data_url)}" alt=""/>`
        : `<span>${escapeHtmlJs(latest.metadata.format)}</span>`}
    </div>
    <div class="continue-info">
      <span class="continue-kicker">Продолжить чтение</span>
      <div class="continue-title">${escapeHtmlJs(latest.metadata.title)}</div>
      <div class="continue-sub">${escapeHtmlJs(latest.metadata.author || latest.metadata.format)} · Глава ${(latest.lastChapter || 0) + 1} из ${latest.chapterCount || 1}</div>
      <div class="continue-progress-row">
        <div class="book-progress-bar"><div class="book-progress-fill" style="width:${pct}%"></div></div>
        <span class="continue-pct">${pct}%</span>
      </div>
    </div>
    <button class="primary-pill-btn">Читать</button>
  `;
  card.onclick = () => openReader(latest);
}

function updateSelectionUI() {
  const toggleBtn = el('btn-toggle-select');
  const delBtn = el('btn-delete-selected');
  const clearBtn = el('btn-clear-library');
  toggleBtn.classList.toggle('active', selectMode);
  toggleBtn.textContent = selectMode ? 'Готово' : 'Выбрать';
  delBtn.classList.toggle('hidden', !selectMode || selectedIds.size === 0);
  el('selected-count').textContent = String(selectedIds.size);
  clearBtn.classList.toggle('hidden', !selectMode || allBooksCache.length === 0);
  el('book-grid').classList.toggle('select-mode', selectMode);
}

function renderLibraryGrid() {
  const grid = el('book-grid');
  const filtered = allBooksCache.filter((b) => {
    if (formatFilter !== 'ALL' && b.metadata.format !== formatFilter) return false;
    if (searchQuery && !(b._searchKey || '').includes(searchQuery)) return false;
    return true;
  });

  const sortBy = prefs.sortBy || 'recent';
  if (sortBy === 'title') {
    filtered.sort((a, b) => (a.metadata.title || '').localeCompare(b.metadata.title || '', 'ru'));
  } else if (sortBy === 'author') {
    filtered.sort((a, b) => (a.metadata.author || 'яяя').localeCompare(b.metadata.author || 'яяя', 'ru'));
  } else if (sortBy === 'progress') {
    filtered.sort((a, b) => calcBookPercent(b) - calcBookPercent(a));
  }

  el('book-count').textContent = `${filtered.length} ${pluralizeBooks(filtered.length)}`;
  grid.innerHTML = '';

  const gradients = [
    'linear-gradient(145deg, #1A73E8, #6750A4)',
    'linear-gradient(145deg, #0D9488, #1D4ED8)',
    'linear-gradient(145deg, #BE185D, #7C3AED)',
    'linear-gradient(145deg, #D97706, #B91C1C)',
    'linear-gradient(145deg, #334155, #0F172A)',
  ];

  const frag = document.createDocumentFragment();
  filtered.forEach((book, idx) => {
    const isSelected = selectedIds.has(book.id);
    const card = document.createElement('div');
    card.className = 'book-card' + (isSelected ? ' selected' : '');
    const progress = calcBookPercent(book);

    const coverStyle = book.metadata.cover_data_url
      ? ''
      : `style="background:${gradients[idx % gradients.length]}"`;

    card.innerHTML = `
      <div class="book-select-check">${isSelected ? '✓' : ''}</div>
      <div class="book-cover" ${coverStyle}>
        ${book.metadata.cover_data_url ? `<img loading="lazy" decoding="async" src="${escapeHtmlJs(book.metadata.cover_data_url)}" alt=""/>` : ''}
        <span class="book-badge">${escapeHtmlJs(book.metadata.format)}</span>
        ${book.metadata.cover_data_url ? '' : `<div class="book-cover-title">${escapeHtmlJs(book.metadata.title)}</div>`}
      </div>
      <div class="book-meta">
        <div class="book-meta-title">${escapeHtmlJs(book.metadata.title)}</div>
        <div class="book-meta-author">${escapeHtmlJs(book.metadata.author || 'Локальная книга')}</div>
        ${book.cliffhanger ? `<div class="book-cliffhanger">«${escapeHtmlJs(book.cliffhanger)}»</div>` : ''}
        <div class="book-progress-bar"><div class="book-progress-fill" style="width:${progress}%"></div></div>
      </div>
      <button class="book-delete-btn" title="Удалить из библиотеки" aria-label="Удалить">✕</button>
    `;

    card.querySelector('.book-delete-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`Удалить «${book.metadata.title || book.filename}» и её закладки?`)) return;
      await deleteBooksByIds([book.id]);
      await refreshLibraryState();
      showToast('Книга удалена');
    });

    card.addEventListener('click', () => {
      if (selectMode) {
        const nowSelected = !selectedIds.has(book.id);
        if (nowSelected) selectedIds.add(book.id);
        else selectedIds.delete(book.id);
        card.classList.toggle('selected', nowSelected);
        const chk = card.querySelector('.book-select-check');
        if (chk) chk.textContent = nowSelected ? '✓' : '';
        updateSelectionUI();
      } else {
        openReader(book);
      }
    });
    frag.appendChild(card);
  });
  grid.appendChild(frag);
}

// ==================== PDF ENGINE ====================

async function ensurePdfJs() {
  if (pdfjsLib) return pdfjsLib;
  try {
    pdfjsLib = await import('./vendor/pdf.min.mjs');
    pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';
    return pdfjsLib;
  } catch (err) {
    console.warn('Local PDF.js unavailable:', err);
    return null;
  }
}

async function inspectPdfLazy(filename, bytes) {
  const lib = await ensurePdfJs();
  const stem = filename.replace(/\.pdf$/i, '');
  if (!lib) {
    return {
      metadata: { title: stem, author: '', language: '', format: 'PDF', cover_data_url: null },
      chapters: [{ id: 'pdf-0', title: 'Страница 1', html: '' }],
    };
  }

  const pdf = await lib.getDocument({ data: bytes.slice() }).promise;
  const metaInfo = await pdf.getMetadata().catch(() => ({}));
  const title = metaInfo?.info?.Title?.trim() || stem;
  const author = metaInfo?.info?.Author?.trim() || '';

  const chapters = Array.from({ length: pdf.numPages }, (_, i) => ({
    id: `pdf-page-${i + 1}`,
    title: `Страница ${i + 1}`,
    html: null,
  }));

  return {
    metadata: { title, author, language: '', format: 'PDF', cover_data_url: null },
    chapters,
  };
}

async function extractSinglePdfPageHtml(pageNum) {
  const key = `${currentBookMeta.id}:${pageNum}`;
  if (pdfPageTextCache.has(key)) return pdfPageTextCache.get(key);
  if (!currentPdfDoc) {
    return '<p>Для отображения PDF необходима сборка через GitHub Actions (встраивает локальный PDF.js).</p>';
  }

  const page = await currentPdfDoc.getPage(pageNum);
  const tc = await page.getTextContent();
  let html = '';
  let line = '';
  let lastY = null;

  for (const item of tc.items) {
    const y = item.transform ? Math.round(item.transform[5]) : null;
    if (lastY !== null && y !== null && Math.abs(lastY - y) > 14 && line.trim()) {
      html += `<p>${escapeHtmlJs(line.trim())}</p>`;
      line = '';
    }
    line += item.str + (item.hasEOL ? ' ' : '');
    lastY = y;
  }
  if (line.trim()) html += `<p>${escapeHtmlJs(line.trim())}</p>`;
  if (!html) html = `<p class="muted">[Страница ${pageNum}: графический PDF — переключитесь на режим «Стр.»]</p>`;

  if (pdfPageTextCache.size >= MAX_CACHE_ENTRIES) {
    pdfPageTextCache.delete(pdfPageTextCache.keys().next().value);
  }
  pdfPageTextCache.set(key, html);
  return html;
}

// ==================== PER-CHAPTER READER & PREFETCH ====================

async function loadRawChapterCached(bookId, idx) {
  if (rawChapterCache.has(idx)) return rawChapterCache.get(idx);
  const html = await getChapterHtml(bookId, idx);
  if (rawChapterCache.size >= MAX_CACHE_ENTRIES) {
    rawChapterCache.delete(rawChapterCache.keys().next().value);
  }
  rawChapterCache.set(idx, html);
  return html;
}

async function openReader(meta) {
  const toc = await getBookToc(meta.id);
  if (!toc) {
    showToast('Не удалось загрузить оглавление книги');
    return;
  }

  currentBookMeta = meta;
  currentBookToc = toc;
  currentChapterIdx = Math.min(meta.lastChapter || 0, Math.max(0, toc.chaptersMeta.length - 1));
  if (currentPdfDoc?.destroy) { currentPdfDoc.destroy().catch(() => {}); }
  currentPdfDoc = null;
  rawChapterCache.clear();
  bionicCache.clear();
  pdfPageTextCache.clear();
  setChromeHidden(false);

  const isPdf = meta.metadata.format === 'PDF' && toc.hasPdf;
  el('pdf-mode-switch').classList.toggle('hidden', !isPdf);

  if (isPdf) {
    pdfViewMode = prefs.pdfViewMode === 'reflow' ? 'reflow' : 'canvas';
    el('btn-pdf-canvas').classList.toggle('active', pdfViewMode === 'canvas');
    el('btn-pdf-reflow').classList.toggle('active', pdfViewMode === 'reflow');
    const [lib, rawBytes] = await Promise.all([ensurePdfJs(), getPdfBytes(meta.id)]);
    if (lib && rawBytes) {
      currentPdfDoc = await lib.getDocument({ data: new Uint8Array(rawBytes).slice() }).promise;
    }
  }

  el('library-view').classList.remove('active');
  el('reader-view').classList.add('active');
  el('reader-book-title').textContent = meta.metadata.title;
  el('reader-content').lang = meta.metadata.language || 'ru';

  if (prefs.wakeLock) acquireWakeLock();
  const prevOpened = meta.lastOpened;
  startFlowTracker();
  startGhostPacerSession(meta);
  buildToc();
  await renderCurrentChapter(true);
  maybeShowReentryCard({ ...meta, lastOpened: prevOpened });
}

function closeReader() {
  flushPendingSaves();
  clearActiveSearchHighlights();
  hideSelectionPopover();
  hideCheckpointCard();
  hideReentryCard();
  stopFlowTracker();
  stopGhostPacerSession();
  el('cinema-vignette')?.classList.add('hidden');
  el('tunnel-pacer')?.classList.add('hidden');
  el('chapter-density-bar')?.classList.add('hidden');
  if (wasmReady) callWorker('clear_search_book').catch(() => {});
  searchCachedBookId = null;
  closeRsvpModal();
  closeSwipeFeed();
  closeSearchModal();
  stopTts();
  stopAutoScroll();
  if (currentPdfDoc?.destroy) { currentPdfDoc.destroy().catch(() => {}); }
  releaseWakeLock();
  releasePdfCanvases(el('pdf-canvas-container'));
  hideFocusRuler();
  if (currentPdfRenderTask) {
    try { currentPdfRenderTask.cancel(); } catch {}
    currentPdfRenderTask = null;
  }
  disconnectBeeLineObserver();
  closeOverlays();
  setChromeHidden(false);
  currentBookMeta = null;
  currentBookToc = null;
  currentPdfDoc = null;
  rawChapterCache.clear();
  bionicCache.clear();
  pdfPageTextCache.clear();
  el('reader-view').classList.remove('active');
  el('library-view').classList.add('active');
  refreshLibraryState();
}

function buildToc() {
  const toc = el('toc-list');
  toc.innerHTML = '';
  const frag = document.createDocumentFragment();
  currentBookToc.chaptersMeta.forEach((ch, idx) => {
    const btn = document.createElement('button');
    btn.className = 'toc-item' + (idx === currentChapterIdx ? ' active' : '');
    btn.textContent = ch.title || `Глава ${idx + 1}`;
    btn.addEventListener('click', () => {
      goToChapter(idx);
      closeOverlays();
    });
    frag.appendChild(btn);
  });
  toc.appendChild(frag);
}

function isPdfCanvasActive() {
  return Boolean(currentBookMeta?.metadata?.format === 'PDF' && currentPdfDoc && pdfViewMode === 'canvas');
}

let pendingHighlightQuery = '';

async function goToChapter(idx, highlightQuery = '') {
  if (!currentBookMeta || !currentBookToc) return;
  hideSelectionPopover();
  pendingHighlightQuery = (highlightQuery || '').trim();
  const clamped = Math.max(0, Math.min(idx, currentBookToc.chaptersMeta.length - 1));
  currentChapterIdx = clamped;
  currentBookMeta.lastChapter = clamped;
  currentBookMeta.lastScrollRatio = 0;
  currentBookMeta.lastOpened = Date.now();
  updateBookMeta(currentBookMeta).catch(() => {});
  await renderCurrentChapter(false);
}

async function getTransformedHtmlCached(rawHtml, chIdx) {
  if (!prefs.bionicEnabled && !prefs.chunking && !prefs.dialogues && !prefs.anchors) return rawHtml;
  const key = `${chIdx}:${prefs.chunking ? 1 : 0}:${prefs.dialogues ? 1 : 0}:${prefs.anchors ? 1 : 0}:${prefs.bionicEnabled ? 1 : 0}:${prefs.bionicFixation}:${prefs.bionicSaccade}`;
  if (bionicCache.has(key)) return bionicCache.get(key);

  const transformed = await callWorker('transform', {
    html: rawHtml,
    chunking: Boolean(prefs.chunking),
    dialogues: Boolean(prefs.dialogues),
    anchors: Boolean(prefs.anchors),
    maxSentences: 2,
    bionic: Boolean(prefs.bionicEnabled),
    fixation: prefs.bionicFixation / 100,
    saccade: prefs.bionicSaccade,
  });

  if (bionicCache.size >= MAX_CACHE_ENTRIES) {
    bionicCache.delete(bionicCache.keys().next().value);
  }
  bionicCache.set(key, transformed);
  return transformed;
}

function scheduleNextChapterPrefetch() {
  if (!currentBookMeta || !currentBookToc || !wasmReady) return;
  const total = currentBookToc.chaptersMeta.length;
  const targets = [currentChapterIdx + 1, currentChapterIdx - 1].filter((i) => i >= 0 && i < total);
  if (!targets.length) return;
  const bookId = currentBookMeta.id;

  const run = async () => {
    for (const idx of targets) {
      try {
        const html = await loadRawChapterCached(bookId, idx);
        if ((prefs.bionicEnabled || prefs.chunking || prefs.dialogues || prefs.anchors) && html) {
          await getTransformedHtmlCached(html, idx);
        }
      } catch {}
    }
  };
  if ('requestIdleCallback' in window) window.requestIdleCallback(run, { timeout: 1000 });
  else setTimeout(run, 180);
}

async function renderCurrentChapter(restoreScroll = false) {
  if (!currentBookMeta || !currentBookToc) return;
  const gen = ++renderGeneration;
  disconnectBeeLineObserver();

  const chMeta = currentBookToc.chaptersMeta[currentChapterIdx];
  const total = currentBookToc.chaptersMeta.length;

  el('reader-chapter-title').textContent = chMeta.title || `Глава ${currentChapterIdx + 1}`;
  el('chapter-slider').max = Math.max(0, total - 1);
  el('chapter-slider').value = currentChapterIdx;
  el('reader-progress-text').textContent = `${currentChapterIdx + 1} / ${total}`;
  el('btn-prev-chapter').disabled = currentChapterIdx <= 0;
  el('btn-next-chapter').disabled = currentChapterIdx >= total - 1;

  document.querySelectorAll('#toc-list .toc-item').forEach((item, i) =>
    item.classList.toggle('active', i === currentChapterIdx)
  );

  const contentEl = el('reader-content');
  const pdfEl = el('pdf-canvas-container');
  const scrollEl = el('reader-scroll');

  if (isPdfCanvasActive()) {
    el('chapter-density-bar')?.classList.add('hidden');
    el('tunnel-pacer')?.classList.add('hidden');
    contentEl.classList.add('hidden');
    pdfEl.classList.remove('hidden');
    await renderPdfPageCanvas(currentChapterIdx + 1);
    scrollEl.scrollTop = 0;
    updateMicroProgress(0);
  } else {
    pdfEl.classList.add('hidden');
    contentEl.classList.remove('hidden');

    let rawHtml = await loadRawChapterCached(currentBookMeta.id, currentChapterIdx);
    if (gen !== renderGeneration) return;

    if (rawHtml === null && currentBookMeta.metadata.format === 'PDF') {
      rawHtml = await extractSinglePdfPageHtml(currentChapterIdx + 1);
    }

    let html = rawHtml || '';
    if ((prefs.bionicEnabled || prefs.chunking || prefs.dialogues || prefs.anchors) && wasmReady) {
      html = await getTransformedHtmlCached(html, currentChapterIdx);
    }
    if (gen !== renderGeneration) return;

    contentEl.classList.remove('chapter-animate');
    contentEl.innerHTML = html;
    void contentEl.offsetWidth;
    contentEl.classList.add('chapter-animate');
    const plainText = (contentEl.innerText || '').trim();
    currentChapterWordCount = plainText ? plainText.split(/\s+/).length : 0;
    resetChapterMilestones();
    renderChapterDensityBar(contentEl, plainText);
    initSpotlightTunnel();
    initBlurReveal();

    const savedRatio = restoreScroll ? (currentBookMeta.lastScrollRatio || 0) : 0;
    const hq = pendingHighlightQuery;
    pendingHighlightQuery = '';
    requestAnimationFrame(() => {
      refreshCachedMaxScroll();
      if (hq) {
        const firstMark = applySearchHighlights(contentEl, hq);
        if (firstMark) {
          firstMark.scrollIntoView({ behavior: 'smooth', block: 'center' });
          lastScrollTop = scrollEl.scrollTop;
          updateMicroProgress(Math.max(0, Math.min(1, scrollEl.scrollTop / cachedMaxScroll)));
        } else {
          scrollEl.scrollTop = 0;
          lastScrollTop = 0;
          updateMicroProgress(0);
        }
      } else {
        clearActiveSearchHighlights(false);
        scrollEl.scrollTop = Math.round(cachedMaxScroll * savedRatio);
        lastScrollTop = scrollEl.scrollTop;
        updateMicroProgress(savedRatio);
      }
      if (prefs.beelineEnabled) {
        setupLazyBeeLineObserver(false);
      }
    });

    scheduleNextChapterPrefetch();
  }
}

function releasePdfCanvases(container) {
  if (!container) return;
  container.querySelectorAll('canvas').forEach((c) => {
    c.width = 0;
    c.height = 0;
  });
  container.innerHTML = '';
}

async function renderPdfPageCanvas(pageNum) {
  if (currentPdfRenderTask) {
    try { currentPdfRenderTask.cancel(); } catch {}
    currentPdfRenderTask = null;
  }

  const container = el('pdf-canvas-container');
  releasePdfCanvases(container);
  if (!currentPdfDoc) return;

  const page = await currentPdfDoc.getPage(pageNum);
  const isIosDev = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const dpr = Math.min(window.devicePixelRatio || 1, isIosDev ? 1.75 : 2);
  const targetWidth = Math.min(window.innerWidth - 28, 920);
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = (targetWidth / baseViewport.width) * dpr;
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.className = 'pdf-page-canvas';
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  canvas.style.width = `${viewport.width / dpr}px`;
  canvas.style.height = `${viewport.height / dpr}px`;

  container.appendChild(canvas);
  const ctx = canvas.getContext('2d', { alpha: false });
  currentPdfRenderTask = page.render({ canvasContext: ctx, viewport });
  try {
    await currentPdfRenderTask.promise;
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') console.warn('PDF render:', err);
  } finally {
    currentPdfRenderTask = null;
  }
}

function disconnectBeeLineObserver() {
  if (beelineObserver) {
    beelineObserver.disconnect();
    beelineObserver = null;
  }
}

function getBeeLinePaletteRgb(palette, darkMode) {
  const base = darkMode ? [230, 232, 238] : [28, 30, 35];
  let a, b;
  switch (palette) {
    case 'bright':
      a = darkMode ? [96, 165, 250] : [0, 102, 255];
      b = darkMode ? [244, 114, 182] : [217, 0, 108];
      break;
    case 'ocean':
      a = darkMode ? [56, 189, 248] : [2, 106, 167];
      b = darkMode ? [52, 211, 153] : [13, 148, 136];
      break;
    case 'sunset':
      a = darkMode ? [251, 146, 60] : [194, 65, 12];
      b = darkMode ? [192, 132, 252] : [126, 34, 206];
      break;
    case 'grayscale':
      a = darkMode ? [148, 163, 184] : [100, 116, 139];
      b = darkMode ? [248, 250, 252] : [15, 23, 42];
      break;
    case 'night':
      a = [129, 140, 248];
      b = [45, 212, 191];
      break;
    default:
      a = darkMode ? [96, 165, 250] : [26, 86, 219];
      b = darkMode ? [248, 113, 113] : [185, 28, 28];
  }
  return [a, base, b];
}

function paintBeeLineWordsSync(flatEls, lineIdxArr, progArr, palette, darkMode) {
  const [colorA, base, colorB] = getBeeLinePaletteRgb(palette, darkMode);
  for (let i = 0; i < flatEls.length; i++) {
    const even = (lineIdxArr[i] & 1) === 0;
    const start = even ? colorA : colorB;
    const end = even ? colorB : colorA;
    const p = progArr[i];
    let r, g, b;
    if (p < 0.5) {
      const t = p * 2;
      r = Math.round(start[0] + (base[0] - start[0]) * t);
      g = Math.round(start[1] + (base[1] - start[1]) * t);
      b = Math.round(start[2] + (base[2] - start[2]) * t);
    } else {
      const t = (p - 0.5) * 2;
      r = Math.round(base[0] + (end[0] - base[0]) * t);
      g = Math.round(base[1] + (end[1] - base[1]) * t);
      b = Math.round(base[2] + (end[2] - base[2]) * t);
    }
    flatEls[i].style.color = `rgb(${r},${g},${b})`;
  }
}

function setupLazyBeeLineObserver(forceRecolor = false) {
  disconnectBeeLineObserver();
  if (!prefs.beelineEnabled) return;

  const root = el('reader-content');
  const blocks = Array.from(root.querySelectorAll('p, li, blockquote, h1, h2, h3, h4'));
  if (!blocks.length) return;

  if (forceRecolor) blocks.forEach((b) => delete b.dataset.blColored);

  let runningLineOffset = 0;
  beelineObserver = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((entry) => entry.isIntersecting && !entry.target.dataset.blColored)
        .map((entry) => entry.target);
      if (!visible.length) return;

      // Phase 1 (Batch DOM Write): wrap all newly visible blocks before any layout read
      visible.forEach((block) => {
        block.dataset.blColored = '1';
        wrapBlockWords(block);
      });

      // Phase 2 (Single Frame Batch Read + Instant Sync Paint): zero layout thrashing & zero async flicker
      requestAnimationFrame(() => {
        const flatEls = [];
        const lineIdxArr = [];
        const progArr = [];

        for (const block of visible) {
          const words = block.querySelectorAll('.bl-word');
          if (!words.length) continue;
          const lines = [];
          let curLine = [];
          let lastTop = null;

          for (let i = 0; i < words.length; i++) {
            const w = words[i];
            const rect = w.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) continue;
            if (lastTop === null || Math.abs(rect.top - lastTop) <= 6) {
              curLine.push({ el: w, left: rect.left, right: rect.right });
              if (lastTop === null) lastTop = rect.top;
            } else {
              lines.push(curLine);
              curLine = [{ el: w, left: rect.left, right: rect.right }];
              lastTop = rect.top;
            }
          }
          if (curLine.length) lines.push(curLine);

          for (let l = 0; l < lines.length; l++) {
            const line = lines[l];
            const minLeft = line[0].left;
            const spanW = Math.max(1, line[line.length - 1].right - minLeft);
            const gLine = runningLineOffset + l;
            for (let j = 0; j < line.length; j++) {
              const item = line[j];
              flatEls.push(item.el);
              lineIdxArr.push(gLine);
              progArr.push(Math.max(0, Math.min(1, ((item.left + item.right) * 0.5 - minLeft) / spanW)));
            }
          }
          runningLineOffset += lines.length;
        }

        if (!flatEls.length) return;
        paintBeeLineWordsSync(flatEls, lineIdxArr, progArr, prefs.beelinePalette, isEffectiveDarkMode());
      });
    },
    { root: el('reader-scroll'), rootMargin: '450px 0px 450px 0px', threshold: 0.01 }
  );

  blocks.forEach((block) => beelineObserver.observe(block));
}

function wrapBlockWords(block) {
  if (block.dataset.blWrapped) return;
  block.dataset.blWrapped = '1';

  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null);
  const textNodes = [];
  let node;
  while ((node = walker.nextNode())) {
    if (node.parentElement?.closest('.bl-word')) continue;
    if (node.nodeValue && node.nodeValue.trim().length > 0) textNodes.push(node);
  }

  for (const tn of textNodes) {
    const parent = tn.parentElement;
    if (parent && (parent.classList.contains('br-lead') || parent.classList.contains('br-tail'))) {
      parent.classList.add('bl-word');
      continue;
    }
    const frag = document.createDocumentFragment();
    const parts = tn.nodeValue.split(/(\s+)/);
    for (const part of parts) {
      if (!part) continue;
      if (/^\s+$/.test(part)) frag.appendChild(document.createTextNode(part));
      else {
        const span = document.createElement('span');
        span.className = 'bl-word';
        span.textContent = part;
        frag.appendChild(span);
      }
    }
    tn.parentNode.replaceChild(frag, tn);
  }
}


function openOverlay(id) {
  closeOverlays();
  setChromeHidden(false);
  el(id).classList.add('open');
  el(id).setAttribute('aria-hidden', 'false');
  el('backdrop').classList.add('open');
}

function closeOverlays() {
  ['toc-drawer', 'settings-sheet'].forEach((id) => {
    el(id).classList.remove('open');
    el(id).setAttribute('aria-hidden', 'true');
  });
  el('backdrop').classList.remove('open');
}

let toastTimer = null;
function showToast(msg) {
  const t = el('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

function escapeHtmlJs(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pluralizeBooks(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'книга';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'книги';
  return 'книг';
}


// ==================== v1.6 ADHD FOCUS SUITE ====================
let focusRulerY = Math.round(window.innerHeight * 0.45);
let audioCtx = null;
let noiseSource = null;
let noiseGain = null;
let sprintInterval = null;
let sprintRemainingSec = 0;

// RSVP State
let rsvpWords = [];
let rsvpIndex = 0;
let rsvpPlaying = false;
let rsvpTimer = null;

function hideFocusRuler() {
  el('focus-mask-top')?.classList.add('hidden');
  el('focus-mask-bottom')?.classList.add('hidden');
}

function updateFocusRulerPosition(clientY = null) {
  const topEl = el('focus-mask-top');
  const botEl = el('focus-mask-bottom');
  if (!topEl || !botEl) return;
  const active = Boolean(currentBookMeta && prefs.focusRuler);
  topEl.classList.toggle('hidden', !active);
  botEl.classList.toggle('hidden', !active);
  if (!active) return;

  if (clientY !== null) focusRulerY = clientY;
  const bandH = prefs.rulerHeight ?? 110;
  const alpha = ((prefs.rulerOpacity ?? 58) / 100).toFixed(2);
  const topH = Math.max(0, Math.round(focusRulerY - bandH / 2));
  const botTop = Math.min(window.innerHeight, Math.round(focusRulerY + bandH / 2));

  topEl.style.height = `${topH}px`;
  topEl.style.background = `rgba(0, 0, 0, ${alpha})`;
  botEl.style.top = `${botTop}px`;
  botEl.style.height = `${Math.max(0, window.innerHeight - botTop)}px`;
  botEl.style.background = `rgba(0, 0, 0, ${alpha})`;
}

// Offline Web Audio API Brown & Pink Noise Synthesizer
function updateBackgroundNoise() {
  const mode = prefs.noiseMode || 'off';
  const vol = Math.max(0.01, Math.min(1, (prefs.noiseVol ?? 35) / 100)) * 0.28;

  if (mode === 'off') {
    if (noiseSource) {
      try { noiseSource.stop(); } catch {}
      noiseSource.disconnect();
      noiseSource = null;
    }
    return;
  }

  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) {
    showToast('Web Audio API не поддерживается этим браузером');
    return;
  }
  if (!audioCtx) audioCtx = new AudioContextClass();
  if (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') {
    audioCtx.resume().catch(() => {});
  }

  if (noiseSource) {
    try { noiseSource.stop(); } catch {}
    noiseSource.disconnect();
    noiseSource = null;
  }

  const sampleRate = audioCtx.sampleRate;
  const length = sampleRate * 4; // 4-second seamless loop
  const buffer = audioCtx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);

  if (mode === 'velvet') {
    // Warm Velvet Brown Noise + 40Hz Stereo Binaural Sub-Hum (110Hz L / 150Hz R)
    const stereo = audioCtx.createBuffer(2, length, sampleRate);
    const L = stereo.getChannelData(0);
    const R = stereo.getChannelData(1);
    let lastL = 0, lastR = 0;
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const wL = Math.random() * 2 - 1;
      const wR = Math.random() * 2 - 1;
      lastL = (lastL + 0.018 * wL) / 1.018;
      lastR = (lastR + 0.018 * wR) / 1.018;
      const binauralL = Math.sin(2 * Math.PI * 110 * t) * 0.11;
      const binauralR = Math.sin(2 * Math.PI * 150 * t) * 0.11;
      L[i] = lastL * 2.9 + binauralL;
      R[i] = lastR * 2.9 + binauralR;
    }
    const fadeV = Math.min(2048, length >> 4);
    for (let i = 0; i < fadeV; i++) {
      const k = i / fadeV;
      L[length - fadeV + i] = L[length - fadeV + i] * (1 - k) + L[i] * k;
      R[length - fadeV + i] = R[length - fadeV + i] * (1 - k) + R[i] * k;
    }
    noiseSource = audioCtx.createBufferSource();
    noiseSource.buffer = stereo;
    noiseSource.loop = true;
    noiseGain = audioCtx.createGain();
    noiseGain.gain.value = vol * 0.92;
    noiseSource.connect(noiseGain);
    noiseGain.connect(audioCtx.destination);
    noiseSource.start();
    return;
  }

  if (mode === 'gamma') {
    // 40Hz Gamma Binaural Focus (200Hz left ear + 240Hz right ear) — pure Web Audio API
    const stereo = audioCtx.createBuffer(2, length, sampleRate);
    const L = stereo.getChannelData(0);
    const R = stereo.getChannelData(1);
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      L[i] = Math.sin(2 * Math.PI * 200 * t) * 0.25;
      R[i] = Math.sin(2 * Math.PI * 240 * t) * 0.25;
    }
    noiseSource = audioCtx.createBufferSource();
    noiseSource.buffer = stereo;
    noiseSource.loop = true;
    noiseGain = audioCtx.createGain();
    noiseGain.gain.value = vol * 0.7;
    noiseSource.connect(noiseGain);
    noiseGain.connect(audioCtx.destination);
    noiseSource.start();
    return;
  }

  if (mode === 'brown') {
    let lastOut = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      data[i] = (lastOut + 0.02 * white) / 1.02;
      lastOut = data[i];
      data[i] *= 3.2;
    }
  } else {
    // Paul Kellet's Pink Noise filter
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.09;
      b6 = white * 0.115926;
    }
  }

  // Soft crossfade loop ends to eliminate clicks
  const fade = Math.min(2048, length >> 4);
  for (let i = 0; i < fade; i++) {
    const t = i / fade;
    data[length - fade + i] = data[length - fade + i] * (1 - t) + data[i] * t;
  }

  noiseSource = audioCtx.createBufferSource();
  noiseSource.buffer = buffer;
  noiseSource.loop = true;

  noiseGain = audioCtx.createGain();
  noiseGain.gain.value = vol;

  noiseSource.connect(noiseGain);
  noiseGain.connect(audioCtx.destination);
  noiseSource.start();
}

// Sprint Timer
function startSprintTimer(minutes) {
  clearInterval(sprintInterval);
  const badge = el('sprint-badge');
  if (!minutes || minutes <= 0) {
    badge.classList.add('hidden');
    showToast('Таймер остановлен');
    return;
  }
  sprintRemainingSec = minutes * 60;
  badge.classList.remove('hidden');
  renderSprintTime();
  showToast(`Спринт фокуса: ${minutes} мин`);

  sprintInterval = setInterval(() => {
    sprintRemainingSec--;
    if (sprintRemainingSec <= 0) {
      clearInterval(sprintInterval);
      badge.classList.add('hidden');
      haptic([40, 80, 40]);
      showToast('Спринт завершён! Отличная сессия чтения');
    } else {
      renderSprintTime();
    }
  }, 1000);
}

function renderSprintTime() {
  const m = String(Math.floor(sprintRemainingSec / 60)).padStart(2, '0');
  const s = String(sprintRemainingSec % 60).padStart(2, '0');
  el('sprint-badge-time').textContent = `${m}:${s}`;
}

// RSVP Speed-Reader (ORP Highlighted)
function openRsvpModal() {
  if (!currentBookMeta) return;
  const text = el('reader-content')?.innerText || '';
  rsvpWords = text.trim().split(/\s+/).filter(Boolean);
  if (!rsvpWords.length) {
    showToast('Переключитесь в текстовый режим для RSVP');
    return;
  }
  rsvpIndex = 0;
  rsvpPlaying = false;
  clearTimeout(rsvpTimer);
  el('btn-rsvp-play').textContent = 'Старт';
  el('rsvp-modal').classList.remove('hidden');
  renderRsvpWord();
}

function closeRsvpModal() {
  rsvpPlaying = false;
  clearTimeout(rsvpTimer);
  el('rsvp-modal')?.classList.add('hidden');
}

function renderRsvpWord() {
  const word = rsvpWords[rsvpIndex] || '';
  const len = word.length;
  const orpIdx = len <= 1 ? 0 : len <= 5 ? 1 : len <= 9 ? 2 : len <= 13 ? 3 : 4;
  el('rsvp-pre').textContent = word.slice(0, orpIdx);
  el('rsvp-orp').textContent = word.charAt(orpIdx) || '•';
  el('rsvp-post').textContent = word.slice(orpIdx + 1);
  const pct = rsvpWords.length > 1 ? Math.round((rsvpIndex / (rsvpWords.length - 1)) * 100) : 100;
  el('rsvp-progress-fill').style.width = `${pct}%`;
}

function tickRsvp() {
  if (!rsvpPlaying) return;
  renderRsvpWord();
  const word = rsvpWords[rsvpIndex] || '';
  const baseMs = Math.round(60000 / (prefs.rsvpWpm || 300));
  let delay = baseMs;
  if (/[.!?…]$/.test(word)) delay = Math.round(baseMs * 2.1);
  else if (/[,;:—]$/.test(word)) delay = Math.round(baseMs * 1.45);
  else if (word.length > 10) delay = Math.round(baseMs * 1.25);

  rsvpTimer = setTimeout(() => {
    if (!rsvpPlaying) return;
    if (rsvpIndex + 1 < rsvpWords.length) {
      rsvpIndex++;
      tickRsvp();
    } else {
      rsvpPlaying = false;
      el('btn-rsvp-play').textContent = 'Повторить';
      showToast('Глава прочитана в RSVP');
    }
  }, delay);
}

function bindAdhdFocusEvents() {
  el('toggle-focus-ruler')?.addEventListener('change', (e) => {
    prefs.focusRuler = e.target.checked;
    persistPrefs(false, false);
    updateFocusRulerPosition();
  });
  el('range-ruler-height')?.addEventListener('input', (e) => {
    prefs.rulerHeight = Number(e.target.value);
    persistPrefs(false, false);
  });
  el('range-ruler-opacity')?.addEventListener('input', (e) => {
    prefs.rulerOpacity = Number(e.target.value);
    persistPrefs(false, false);
  });

  // Smoothly track pointer/touch vertical position for Focus Ruler (rAF-throttled)
  let rulerRaf = false;
  let pendingRulerY = null;
  el('reader-scroll')?.addEventListener('pointermove', (e) => {
    if (prefs.focusRuler && currentBookMeta) {
      pendingRulerY = e.clientY;
      if (!rulerRaf) {
        rulerRaf = true;
        requestAnimationFrame(() => {
          rulerRaf = false;
          if (pendingRulerY !== null) updateFocusRulerPosition(pendingRulerY);
        });
      }
    }
  }, { passive: true });

  el('toggle-chunking')?.addEventListener('change', (e) => {
    prefs.chunking = e.target.checked;
    persistPrefs(true, false);
  });

  document.querySelectorAll('#noise-mode-group button').forEach((btn) => {
    btn.addEventListener('click', () => {
      prefs.noiseMode = btn.dataset.noise;
      persistPrefs(false, false);
      updateBackgroundNoise();
    });
  });
  el('range-noise-vol')?.addEventListener('input', (e) => {
    prefs.noiseVol = Number(e.target.value);
    persistPrefs(false, false);
    if (noiseGain) noiseGain.gain.value = (prefs.noiseVol / 100) * 0.28;
  });

  document.querySelectorAll('#sprint-timer-group button').forEach((btn) => {
    btn.addEventListener('click', () => {
      startSprintTimer(Number(btn.dataset.mins));
      closeOverlays();
    });
  });
  el('sprint-badge')?.addEventListener('click', () => startSprintTimer(0));

  el('btn-quick-rsvp')?.addEventListener('click', openRsvpModal);
  el('btn-close-rsvp')?.addEventListener('click', closeRsvpModal);
  el('btn-rsvp-play')?.addEventListener('click', () => {
    if (rsvpIndex >= rsvpWords.length - 1) rsvpIndex = 0;
    rsvpPlaying = !rsvpPlaying;
    el('btn-rsvp-play').textContent = rsvpPlaying ? 'Пауза' : 'Старт';
    if (rsvpPlaying) tickRsvp();
    else clearTimeout(rsvpTimer);
  });
  el('btn-rsvp-back')?.addEventListener('click', () => {
    rsvpIndex = Math.max(0, rsvpIndex - 10);
    renderRsvpWord();
  });
  el('btn-rsvp-fwd')?.addEventListener('click', () => {
    rsvpIndex = Math.min(Math.max(0, rsvpWords.length - 1), rsvpIndex + 10);
    renderRsvpWord();
  });
  el('range-rsvp-wpm')?.addEventListener('input', (e) => {
    prefs.rsvpWpm = Number(e.target.value);
    persistPrefs(false, false);
  });

  window.addEventListener('keydown', (e) => {
    if (!currentBookMeta || isEditableTarget(e.target)) return;
    if (e.key.toLowerCase() === 'r' && !e.metaKey && !e.ctrlKey) openRsvpModal();
    if (e.code === 'Space' && !el('rsvp-modal').classList.contains('hidden')) {
      e.preventDefault();
      el('btn-rsvp-play').click();
    }
  });
}

bindAdhdFocusEvents();


// ==================== v2.0 PRO OFFLINE FEATURES ====================

// 1. Rust/WASM Full-Text Book Search
function openSearchModal() {
  if (!currentBookMeta || !currentBookToc) return;
  el('search-modal').classList.remove('hidden');
  el('book-search-input').focus();
}
function closeSearchModal() {
  el('search-modal')?.classList.add('hidden');
}
let searchCachedBookId = null;

function applySearchHighlights(root, query) {
  clearActiveSearchHighlights(false);
  if (!root || !query || query.length < 2) return null;
  const qLower = query.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  const nodes = [];
  let n;
  while ((n = walker.nextNode())) {
    if (n.nodeValue && n.nodeValue.toLowerCase().includes(qLower)) {
      nodes.push(n);
    }
  }
  let firstMark = null;
  let totalMarks = 0;
  for (const tn of nodes) {
    const val = tn.nodeValue;
    const valLower = val.toLowerCase();
    const frag = document.createDocumentFragment();
    let lastIdx = 0;
    let idx;
    while ((idx = valLower.indexOf(qLower, lastIdx)) !== -1) {
      if (idx > lastIdx) frag.appendChild(document.createTextNode(val.slice(lastIdx, idx)));
      const mark = document.createElement('mark');
      mark.className = 'search-match' + (!firstMark ? ' is-first' : '');
      mark.textContent = val.slice(idx, idx + query.length);
      if (!firstMark) firstMark = mark;
      totalMarks++;
      frag.appendChild(mark);
      lastIdx = idx + query.length;
    }
    if (lastIdx < val.length) frag.appendChild(document.createTextNode(val.slice(lastIdx)));
    tn.parentNode?.replaceChild(frag, tn);
  }
  const pill = el('search-clear-pill');
  if (pill && totalMarks > 0) {
    el('search-clear-text').textContent = `Совпадений в главе: ${totalMarks}`;
    pill.classList.remove('hidden');
  }
  return firstMark;
}

function clearActiveSearchHighlights(unwrapDom = true) {
  el('search-clear-pill')?.classList.add('hidden');
  if (!unwrapDom) return;
  const root = el('reader-content');
  if (!root) return;
  root.querySelectorAll('mark.search-match').forEach((m) => {
    m.replaceWith(document.createTextNode(m.textContent || ''));
  });
  root.normalize();
}

async function runBookSearch() {
  if (!currentBookMeta || !currentBookToc || !wasmReady) return;
  const query = el('book-search-input').value.trim();
  const statusEl = el('book-search-status');
  const resultsEl = el('book-search-results');
  if (query.length < 2) {
    statusEl.textContent = 'Введите минимум 2 символа';
    return;
  }
  statusEl.textContent = 'Поиск в Rust/WASM…';
  resultsEl.innerHTML = '';
  try {
    if (searchCachedBookId !== currentBookMeta.id) {
      const chapters = await getAllChaptersForBook(currentBookMeta.id, currentBookToc.chaptersMeta.length);
      await callWorker('set_search_book', { bookId: currentBookMeta.id, chaptersJson: JSON.stringify(chapters) });
      searchCachedBookId = currentBookMeta.id;
    }
    const hitsJson = await callWorker('search', { bookId: currentBookMeta.id, query });
    const hits = JSON.parse(hitsJson);
    statusEl.textContent = hits.length ? `Найдено в ${hits.length} гл.` : 'Совпадений не найдено';
    const frag = document.createDocumentFragment();
    hits.forEach((hit) => {
      const chTitle = currentBookToc.chaptersMeta[hit.chapter_index]?.title || `Глава ${hit.chapter_index + 1}`;
      const btn = document.createElement('button');
      btn.className = 'search-hit';
      btn.innerHTML = `<div class="search-hit-ch">${escapeHtmlJs(chTitle)} (${hit.match_count})</div><div class="search-hit-snip">${escapeHtmlJs(hit.snippet)}</div>`;
      btn.addEventListener('click', () => {
        closeSearchModal();
        goToChapter(hit.chapter_index, query);
      });
      frag.appendChild(btn);
    });
    resultsEl.appendChild(frag);
  } catch (err) {
    statusEl.textContent = `Ошибка поиска: ${err.message}`;
  }
}

// 2. Bookmarks & Markdown Export
async function addCurrentBookmark() {
  if (!currentBookMeta || !currentBookToc) return;
  const scrollEl = el('reader-scroll');
  const maxScroll = Math.max(1, scrollEl.scrollHeight - scrollEl.clientHeight);
  const ratio = Math.max(0, Math.min(1, scrollEl.scrollTop / maxScroll));
  const chTitle = currentBookToc.chaptersMeta[currentChapterIdx]?.title || `Глава ${currentChapterIdx + 1}`;
  const selectedText = window.getSelection?.().toString().trim();
  const excerpt = selectedText || (el('reader-content')?.innerText || '').trim().slice(0, 110);

  await saveBookmark({
    id: `bm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    bookId: currentBookMeta.id,
    bookTitle: currentBookMeta.metadata.title,
    chapterIdx: currentChapterIdx,
    chapterTitle: chTitle,
    scrollRatio: ratio,
    quote: excerpt,
    createdAt: Date.now(),
  });
  haptic(8);
  showToast('Закладка сохранена');
  renderBookmarksList();
}

async function renderBookmarksList() {
  if (!currentBookMeta) return;
  const listEl = el('bookmarks-list');
  const items = await getBookmarksForBook(currentBookMeta.id);
  listEl.innerHTML = '';
  if (!items.length) {
    listEl.innerHTML = '<p class="muted" style="padding:12px;">Закладок пока нет</p>';
    return;
  }
  items.forEach((bm) => {
    const row = document.createElement('div');
    row.className = 'bm-item';
    row.innerHTML = `
      <div>
        <div class="bm-item-title">${escapeHtmlJs(bm.chapterTitle)} (${Math.round((bm.scrollRatio || 0) * 100)}%)</div>
        <div class="bm-item-quote">${escapeHtmlJs(bm.quote || '')}</div>
      </div>
      <button class="bm-del" title="Удалить">✕</button>
    `;
    row.querySelector('.bm-del').addEventListener('click', async (e) => {
      e.stopPropagation();
      await deleteBookmark(bm.id);
      renderBookmarksList();
    });
    row.addEventListener('click', async () => {
      currentBookMeta.lastScrollRatio = bm.scrollRatio || 0;
      currentChapterIdx = bm.chapterIdx;
      closeOverlays();
      await renderCurrentChapter(true);
    });
    listEl.appendChild(row);
  });
}

async function exportBookmarksMarkdown() {
  if (!currentBookMeta) return;
  const items = await getBookmarksForBook(currentBookMeta.id);
  if (!items.length) { showToast('Нет закладок для экспорта'); return; }
  let md = `# Закладки: ${currentBookMeta.metadata.title}\n\n`;
  items.forEach((bm, i) => {
    md += `${i + 1}. **${bm.chapterTitle}** (${Math.round((bm.scrollRatio || 0) * 100)}%)\n   > ${bm.quote || ''}\n\n`;
  });
  downloadTextFile(`${currentBookMeta.metadata.title}-bookmarks.md`, md, 'text/markdown');
}

// 3. Offline TTS (Web Speech API, chunked for Chrome & iOS Safari stability)
let ttsChunks = [];
let ttsChunkIdx = 0;

function splitTextForTts(text, maxLen = 280) {
  const sentences = text.match(/[^.!?…\n]+[.!?…\n]*|[^.!?…\n]+$/g) || [text];
  const chunks = [];
  let buf = '';
  for (const s of sentences) {
    const clean = s.trim();
    if (!clean) continue;
    if (buf && buf.length + clean.length + 1 > maxLen) {
      chunks.push(buf);
      buf = clean;
    } else {
      buf = buf ? `${buf} ${clean}` : clean;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

function setNoiseDucking(duck) {
  if (!noiseGain || !audioCtx) return;
  try {
    const base = Math.max(0.01, Math.min(1, (prefs.noiseVol ?? 35) / 100)) * 0.28;
    const target = duck ? base * 0.45 : base * (prefs.noiseMode === 'velvet' ? 0.92 : prefs.noiseMode === 'gamma' ? 0.7 : 1);
    noiseGain.gain.setTargetAtTime(target, audioCtx.currentTime, 0.18);
  } catch (_) {}
}

function stopTts() {
  ttsSpeaking = false;
  swipeTtsPlaying = false;
  ttsChunks = [];
  ttsChunkIdx = 0;
  if ('speechSynthesis' in window) { if (window.speechSynthesis.paused) window.speechSynthesis.resume(); window.speechSynthesis.cancel(); }
  setNoiseDucking(false);
  el('btn-swipe-speak')?.classList.remove('active');
  document.querySelectorAll('.tts-active-sent').forEach((s) => s.classList.remove('tts-active-sent'));
  const btn = el('btn-tts-toggle');
  if (btn) btn.textContent = '▶ Читать вслух';
}

function speakNextTtsChunk(lang) {
  if (!ttsSpeaking) return;
  if (ttsChunkIdx >= ttsChunks.length) {
    if (currentBookToc && currentChapterIdx + 1 < currentBookToc.chaptersMeta.length) {
      goToChapter(currentChapterIdx + 1).then(() => {
        if (ttsSpeaking) {
          ttsSpeaking = false;
          setTimeout(toggleTts, 350);
        }
      });
    } else {
      stopTts();
    }
    return;
  }
  const utter = new SpeechSynthesisUtterance(ttsChunks[ttsChunkIdx++]);
  utter.rate = prefs.ttsRate ?? 1.0;
  utter.lang = lang;
  utter.onend = () => speakNextTtsChunk(lang);
  utter.onerror = (ev) => {
    if (ev?.error !== 'canceled' && ev?.error !== 'interrupted') stopTts();
  };
  window.speechSynthesis.speak(utter);
}

function toggleTts() {
  if (!('speechSynthesis' in window)) {
    showToast('Озвучка не поддерживается браузером');
    return;
  }
  if (ttsSpeaking) {
    stopTts();
    return;
  }
  const text = (el('reader-content')?.innerText || '').trim();
  if (!text) { showToast('Нет текста для озвучки'); return; }

  const wasSpeaking = window.speechSynthesis.speaking || window.speechSynthesis.pending;
  window.speechSynthesis.cancel();
  ttsChunks = splitTextForTts(text);
  ttsChunkIdx = 0;
  const lang = /[а-яА-ЯёЁ]/.test(text.slice(0, 200)) ? 'ru-RU' : 'en-US';
  ttsSpeaking = true;
  setNoiseDucking(true);
  el('btn-tts-toggle').textContent = '⏸ Остановить озвучку';
  if (wasSpeaking) setTimeout(() => speakNextTtsChunk(lang), 35);
  else speakNextTtsChunk(lang);
}

// 4. Screen Wake Lock API
async function acquireWakeLock() {
  if (!('wakeLock' in navigator) || !prefs.wakeLock) return;
  try { wakeLockSentinel = await navigator.wakeLock.request('screen'); } catch {}
}
function releaseWakeLock() {
  if (wakeLockSentinel) {
    wakeLockSentinel.release().catch(() => {});
    wakeLockSentinel = null;
  }
}

// 5. WASM Memory & IndexedDB Storage Diagnostics + JSON Backup
async function refreshMemoryDiagnostics() {
  const target = el('storage-stats-text');
  if (!target) return;
  let wasmStr = '—';
  let diskStr = '—';
  try {
    if (wasmReady) {
      const bytes = await callWorker('memstats');
      wasmStr = `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
    }
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      const usedMb = ((est.usage || 0) / (1024 * 1024)).toFixed(1);
      diskStr = `${usedMb} МБ`;
    }
  } catch {}
  target.textContent = `WASM RAM: ${wasmStr} · Локальный диск: ${diskStr}`;
}

async function exportFullBackup() {
  const [books, bookmarks, notes, cards] = await Promise.all([getAllBookMeta(), getAllBookmarks(), getAllNotes(), getAllCards()]);
  const progress = books.map((b) => ({
    fileSig: b.fileSig, filename: b.filename, lastChapter: b.lastChapter, lastScrollRatio: b.lastScrollRatio
  }));
  const backup = { version: 3, exportedAt: new Date().toISOString(), prefs, progress, bookmarks, notes, cards };
  downloadTextFile('lumina-reader-backup.json', JSON.stringify(backup, null, 2), 'application/json');
  showToast('Бэкап настроек и прогресса сохранён');
}

async function importFullBackup(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.prefs) {
      prefs = { ...DEFAULT_PREFS, ...data.prefs };
      await saveSettings(prefs);
      applyPrefsToUI();
    }
    if (Array.isArray(data.bookmarks)) {
      for (const bm of data.bookmarks) await saveBookmark(bm);
    }
    if (Array.isArray(data.notes)) {
      for (const n of data.notes) await saveNoteRecord(n);
    }
    if (Array.isArray(data.cards)) {
      for (const c of data.cards) await saveCardRecord(c);
    }
    if (Array.isArray(data.progress)) {
      const sigMap = new Map(data.progress.map((p) => [p.fileSig, p]));
      for (const book of allBooksCache) {
        const match = sigMap.get(book.fileSig);
        if (match) {
          book.lastChapter = match.lastChapter || 0;
          book.lastScrollRatio = match.lastScrollRatio || 0;
          await updateBookMeta(book);
        }
      }
      await refreshLibraryState();
    }
    showToast('Бэкап восстановлен!');
  } catch (err) {
    showToast('Ошибка файла бэкапа');
  }
}

function downloadTextFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function bindV20Events() {
  // v1.7 Theme/Accent/Grain
  el('toggle-auto-theme')?.addEventListener('change', (e) => { prefs.autoTheme = e.target.checked; persistPrefs(false, true); });
  el('toggle-paper-grain')?.addEventListener('change', (e) => { prefs.paperGrain = e.target.checked; persistPrefs(false, false); });
  document.querySelectorAll('#accent-color-group button').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.accent = btn.dataset.accent; persistPrefs(false, false); });
  });
  el('picker-custom-bg')?.addEventListener('input', (e) => {
    prefs.theme = 'custom'; prefs.autoTheme = false; prefs.customBg = e.target.value; persistPrefs(false, true);
  });
  el('picker-custom-text')?.addEventListener('input', (e) => {
    prefs.theme = 'custom'; prefs.autoTheme = false; prefs.customText = e.target.value; persistPrefs(false, false);
  });
  document.querySelectorAll('.theme-swatch').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.autoTheme = false; }, true);
  });
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onScheme = () => { if (prefs.autoTheme) persistPrefs(false, true); };
    if (mq.addEventListener) mq.addEventListener('change', onScheme);
    else if (mq.addListener) mq.addListener(onScheme);
  }

  // v2.0 Search, Bookmarks, TTS, WakeLock, Backup
  el('btn-book-search')?.addEventListener('click', openSearchModal);
  el('btn-close-search')?.addEventListener('click', closeSearchModal);
  el('btn-run-book-search')?.addEventListener('click', runBookSearch);
  el('book-search-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') runBookSearch(); });

  el('btn-add-bookmark')?.addEventListener('click', addCurrentBookmark);
  el('btn-bm-add-now')?.addEventListener('click', addCurrentBookmark);
  el('btn-bm-export-md')?.addEventListener('click', exportBookmarksMarkdown);

  document.querySelectorAll('#drawer-tab-group button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll('#drawer-tab-group button').forEach((b) => b.classList.toggle('active', b === btn));
      el('toc-list').classList.toggle('hidden', tab !== 'toc');
      el('bookmarks-panel').classList.toggle('hidden', tab !== 'bookmarks');
      if (tab === 'bookmarks') renderBookmarksList();
    });
  });

  el('btn-tts-toggle')?.addEventListener('click', toggleTts);
  el('range-tts-rate')?.addEventListener('input', (e) => {
    prefs.ttsRate = Number(e.target.value);
    persistPrefs(false, false);
  });

  el('toggle-wakelock')?.addEventListener('change', (e) => {
    prefs.wakeLock = e.target.checked;
    persistPrefs(false, false);
    if (prefs.wakeLock && currentBookMeta) acquireWakeLock();
    else releaseWakeLock();
  });

  el('btn-settings')?.addEventListener('click', () => refreshMemoryDiagnostics());
  el('btn-export-backup')?.addEventListener('click', exportFullBackup);
  el('import-backup-input')?.addEventListener('change', (e) => {
    if (e.target.files?.[0]) importFullBackup(e.target.files[0]);
    e.target.value = '';
  });

  window.addEventListener('keydown', (e) => {
    if (!currentBookMeta || isEditableTarget(e.target)) return;
    if (e.key.toLowerCase() === 'f' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); openSearchModal(); }
    if (e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey) addCurrentBookmark();
  });
}

bindV20Events();


el('btn-font-dec')?.addEventListener('click', () => {
  prefs.fontSize = Math.max(13, (prefs.fontSize || 19) - 1);
  persistPrefs(false, true);
});
el('btn-font-inc')?.addEventListener('click', () => {
  prefs.fontSize = Math.min(34, (prefs.fontSize || 19) + 1);
  persistPrefs(false, true);
});


el('btn-sheet-rsvp')?.addEventListener('click', () => {
  closeOverlays();
  openRsvpModal();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    flushPendingSaves();
  } else if (document.visibilityState === 'visible' && currentBookMeta && prefs.wakeLock) {
    acquireWakeLock();
  }
});

// ==================== v3.5 SELECTION POPOVER & SEARCH CLEAR ====================
let selPopoverTimer = null;

function hideSelectionPopover() {
  el('selection-popover')?.classList.add('hidden');
}

function updateSelectionPopover() {
  const pop = el('selection-popover');
  const contentEl = el('reader-content');
  if (!pop || !contentEl || !currentBookMeta || isPdfCanvasActive()) {
    hideSelectionPopover();
    return;
  }
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.rangeCount) {
    hideSelectionPopover();
    return;
  }
  const text = sel.toString().trim();
  if (text.length < 3 || !contentEl.contains(sel.anchorNode)) {
    hideSelectionPopover();
    return;
  }
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    hideSelectionPopover();
    return;
  }
  const vvW = window.visualViewport?.width || window.innerWidth;
  const vvH = window.visualViewport?.height || window.innerHeight;
  const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  const cx = Math.max(135, Math.min(vvW - 135, rect.left + rect.width / 2));
  // On touch (iOS/Android), system Copy/Lookup bar sits ABOVE selection — place ours cleanly BELOW when possible
  const topY = isTouch && rect.bottom + 64 < vvH
    ? rect.bottom + 48
    : Math.max(64, Math.min(vvH - 56, rect.top - 10));
  pop.style.left = `${cx}px`;
  pop.style.top = `${topY}px`;
  pop.classList.remove('hidden');
}

document.addEventListener('selectionchange', () => {
  if (!currentBookMeta) return;
  clearTimeout(selPopoverTimer);
  selPopoverTimer = setTimeout(updateSelectionPopover, 140);
});

el('btn-sel-bookmark')?.addEventListener('click', async () => {
  await addCurrentBookmark();
  window.getSelection?.().removeAllRanges();
  hideSelectionPopover();
});

el('btn-sel-note')?.addEventListener('click', async () => {
  if (!currentBookMeta) return;
  const sel = window.getSelection?.().toString().trim();
  if (!sel) return;
  hideSelectionPopover();
  window.getSelection?.().removeAllRanges();
  allNotesCache = await getAllNotes();
  await openOrCreateNoteByTitle(currentBookMeta.metadata.title, `> ${sel}`, { silent: true });
  showToast('📝 Цитата добавлена в заметки книги');
});

el('btn-sel-copy')?.addEventListener('click', async () => {
  const sel = window.getSelection?.().toString().trim();
  if (!sel) return;
  try {
    await navigator.clipboard.writeText(sel);
    showToast('Скопировано в буфер обмена');
  } catch {
    showToast('Не удалось скопировать');
  }
  window.getSelection?.().removeAllRanges();
  hideSelectionPopover();
});

el('search-clear-pill')?.addEventListener('click', () => clearActiveSearchHighlights(true));


// ==================== v3.0 MINI-OBSIDIAN NOTES & AUTO-FLASHCARDS ====================
let allNotesCache = [];
let activeNoteId = null;
let notesSearchQuery = '';
let noteSaveTimer = null;
let returnViewFromNotes = 'library-view';
let studyQueue = [];
let studyIdx = 0;

async function refreshDueCardsBadge() {
  const cards = await getAllCards().catch(() => []);
  const now = Date.now();
  const due = cards.filter((c) => (c.dueAt || 0) <= now).length;
  const badge = el('due-cards-badge');
  if (badge) {
    badge.textContent = String(due);
    badge.classList.toggle('hidden', due === 0);
  }
  const tabCnt = el('tab-due-count');
  if (tabCnt) tabCnt.textContent = String(due);
  return { cards, due };
}

async function openNotesView(fromView = 'library-view', openNoteId = null) {
  returnViewFromNotes = fromView;
  el('library-view').classList.remove('active');
  el('reader-view').classList.remove('active');
  el('notes-view').classList.add('active');
  await refreshNotesAndCardsUI();
  if (openNoteId) selectNoteById(openNoteId);
}

function closeNotesView() {
  el('notes-view').classList.remove('active');
  el(returnViewFromNotes).classList.add('active');
  if (returnViewFromNotes === 'library-view') refreshLibraryState();
}

async function refreshNotesAndCardsUI() {
  allNotesCache = await getAllNotes();
  const { cards, due } = await refreshDueCardsBadge();
  el('notes-stats-sub').textContent = `${allNotesCache.length} заметок · ${cards.length} карточек (${due} к повтору)`;
  renderNotesList();
}

function renderNotesList() {
  const list = el('notes-list');
  const q = notesSearchQuery.toLowerCase();
  const filtered = allNotesCache.filter((n) => {
    if (!q) return true;
    const hay = `${n.title} ${n.body} ${(n.tags || []).join(' ')} ${(n.links || []).join(' ')}`.toLowerCase();
    return hay.includes(q);
  });

  list.innerHTML = '';
  const frag = document.createDocumentFragment();
  filtered.forEach((note) => {
    const btn = document.createElement('button');
    btn.className = 'note-list-item' + (note.id === activeNoteId ? ' active' : '');
    const preview = (note.body || '').replace(/\s+/g, ' ').trim().slice(0, 70) || 'Пустая заметка';
    btn.innerHTML = `<div class="note-item-title">${escapeHtmlJs(note.title || 'Без названия')}</div><div class="note-item-preview">${escapeHtmlJs(preview)}</div>`;
    btn.addEventListener('click', () => selectNoteById(note.id));
    frag.appendChild(btn);
  });
  list.appendChild(frag);
}

function selectNoteById(id) {
  const note = allNotesCache.find((n) => n.id === id);
  activeNoteId = note ? note.id : null;
  el('note-editor-empty').classList.toggle('hidden', Boolean(note));
  el('note-editor-box').classList.toggle('hidden', !note);
  renderNotesList();
  if (!note) return;

  el('note-title-input').value = note.title || '';
  el('note-body-input').value = note.body || '';
  renderNoteChips(note);
  el('note-card-count-badge').textContent = `Карточек в заметке: ${note.cardCount || 0}`;
}

function renderNoteChips(note) {
  const box = el('note-meta-chips');
  box.innerHTML = '';
  (note.links || []).forEach((linkTitle) => {
    const chip = document.createElement('button');
    chip.className = 'wiki-chip';
    chip.textContent = `[[${linkTitle}]]`;
    chip.addEventListener('click', () => openOrCreateNoteByTitle(linkTitle));
    box.appendChild(chip);
  });
  (note.tags || []).forEach((tag) => {
    const chip = document.createElement('button');
    chip.className = 'tag-chip';
    chip.textContent = `#${tag}`;
    chip.addEventListener('click', () => {
      el('notes-search-input').value = `#${tag}`;
      notesSearchQuery = `#${tag}`;
      renderNotesList();
    });
    box.appendChild(chip);
  });
}

async function openOrCreateNoteByTitle(title, initialBody = '', { silent = false } = {}) {
  const found = allNotesCache.find((n) => (n.title || '').toLowerCase() === title.toLowerCase());
  if (found) {
    if (initialBody) {
      found.body = (found.body ? found.body + '\n\n' : '') + initialBody;
      found.updatedAt = Date.now();
      await saveNoteAndAnalyze(found);
    }
    if (!silent) selectNoteById(found.id);
    return found.id;
  }
  const newNote = {
    id: `note_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    title: title || 'Новая заметка',
    body: initialBody,
    tags: [],
    links: [],
    cardCount: 0,
    updatedAt: Date.now(),
  };
  await saveNoteAndAnalyze(newNote);
  allNotesCache.unshift(newNote);
  if (!silent) selectNoteById(newNote.id);
  return newNote.id;
}

async function saveNoteAndAnalyze(note) {
  let analysis = { links: [], tags: [], cards: [] };
  if (wasmReady) {
    try {
      const jsonStr = await callWorker('analyze_note', { md: note.body || '' });
      analysis = JSON.parse(jsonStr);
    } catch {}
  }
  note.links = analysis.links || [];
  note.tags = analysis.tags || [];
  note.cardCount = (analysis.cards || []).length;
  note.updatedAt = Date.now();
  await saveNoteRecord(note);
  await syncCardsForNote(note.id, analysis.cards || []);
  renderNoteChips(note);
  el('note-card-count-badge').textContent = `Карточек в заметке: ${note.cardCount}`;
  await refreshNotesAndCardsUI();
}

function scheduleActiveNoteSave() {
  clearTimeout(noteSaveTimer);
  noteSaveTimer = setTimeout(async () => {
    const note = allNotesCache.find((n) => n.id === activeNoteId);
    if (!note) return;
    note.title = el('note-title-input').value.trim() || 'Без названия';
    note.body = el('note-body-input').value;
    await saveNoteAndAnalyze(note);
  }, 320);
}

// SM-2 Spaced Repetition Study Session
async function startCardsSession(includeAll = false) {
  const allCards = await getAllCards();
  const now = Date.now();
  studyQueue = includeAll ? [...allCards] : allCards.filter((c) => (c.dueAt || 0) <= now);
  studyIdx = 0;

  const doneBox = el('cards-done-state');
  const studyBox = el('card-study-box');
  if (!studyQueue.length) {
    studyBox.classList.add('hidden');
    doneBox.classList.remove('hidden');
    el('btn-review-all-anyway').classList.toggle('hidden', allCards.length === 0);
    return;
  }

  doneBox.classList.add('hidden');
  studyBox.classList.remove('hidden');
  renderStudyCard();
}

function renderStudyCard() {
  const card = studyQueue[studyIdx];
  if (!card) {
    startCardsSession(false);
    return;
  }
  const sourceNote = allNotesCache.find((n) => n.id === card.noteId);
  el('card-queue-progress').textContent = `${studyIdx + 1} / ${studyQueue.length}`;
  el('card-source-note').textContent = sourceNote ? sourceNote.title : 'Заметка';
  el('card-front-text').textContent = card.front;
  el('card-back-text').textContent = card.back;
  el('card-back-wrap').classList.add('hidden');
  el('btn-reveal-card').classList.remove('hidden');
  el('card-rating-row').classList.add('hidden');
}

async function rateCurrentCard(quality) {
  const card = studyQueue[studyIdx];
  if (!card) return;
  haptic(6);

  let { reps = 0, intervalDays = 0, ease = 2.5 } = card;
  const now = Date.now();
  const DAY = 86_400_000;

  if (quality < 3) {
    reps = 0;
    intervalDays = 0;
    card.dueAt = now + 10 * 60_000; // 10 minutes
  } else {
    if (reps === 0) intervalDays = 1;
    else if (reps === 1) intervalDays = 6;
    else intervalDays = Math.round(intervalDays * ease);
    if (quality === 3) intervalDays = Math.max(1, Math.round(intervalDays * 0.7));
    if (quality === 5) intervalDays = Math.round(intervalDays * 1.3);
    reps += 1;
    ease = Math.max(1.3, ease + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02)));
    card.dueAt = now + intervalDays * DAY;
  }
  card.reps = reps;
  card.intervalDays = intervalDays;
  card.ease = ease;
  await saveCardRecord(card);

  studyIdx++;
  if (studyIdx < studyQueue.length) {
    renderStudyCard();
  } else {
    await refreshNotesAndCardsUI();
    await startCardsSession(false);
    showToast('Сессия повторения завершена!');
  }
}

function bindV30NotesEvents() {
  el('btn-open-notes')?.addEventListener('click', () => openNotesView('library-view'));
  el('btn-notes-back')?.addEventListener('click', closeNotesView);

  el('btn-new-note')?.addEventListener('click', async () => {
    // Switch to notes tab if currently on cards
    document.querySelector('#notes-mode-tabs button[data-tab="notes"]')?.click();
    await openOrCreateNoteByTitle(`Заметка ${allNotesCache.length + 1}`);
    el('note-title-input')?.focus();
  });

  el('note-title-input')?.addEventListener('input', scheduleActiveNoteSave);
  el('note-body-input')?.addEventListener('input', scheduleActiveNoteSave);

  el('btn-delete-note')?.addEventListener('click', async () => {
    if (!activeNoteId) return;
    await deleteNoteAndCards(activeNoteId);
    activeNoteId = null;
    await refreshNotesAndCardsUI();
    selectNoteById(null);
    showToast('Заметка и её карточки удалены');
  });

  el('notes-search-input')?.addEventListener('input', (e) => {
    notesSearchQuery = e.target.value.trim();
    renderNotesList();
  });

  el('btn-export-notes-md')?.addEventListener('click', async () => {
    const notes = await getAllNotes();
    if (!notes.length) { showToast('Нет заметок для экспорта'); return; }
    const md = notes.map((n) => `# ${n.title}\n\n${n.body}\n`).join('\n---\n\n');
    downloadTextFile('lumina-notes.md', md, 'text/markdown');
  });

  document.querySelectorAll('#notes-mode-tabs button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll('#notes-mode-tabs button').forEach((b) => b.classList.toggle('active', b === btn));
      el('notes-tab-panel').classList.toggle('hidden', tab !== 'notes');
      el('cards-tab-panel').classList.toggle('hidden', tab !== 'cards');
      if (tab === 'cards') startCardsSession(false);
    });
  });

  el('btn-reveal-card')?.addEventListener('click', () => {
    el('card-back-wrap').classList.remove('hidden');
    el('btn-reveal-card').classList.add('hidden');
    el('card-rating-row').classList.remove('hidden');
  });
  document.querySelectorAll('#card-rating-row button').forEach((btn) => {
    btn.addEventListener('click', () => rateCurrentCard(Number(btn.dataset.q)));
  });
  el('btn-review-all-anyway')?.addEventListener('click', () => startCardsSession(true));

  // Send selected quote / current book context directly into a linked Note!
  el('btn-send-to-note')?.addEventListener('click', async () => {
    if (!currentBookMeta) return;
    const sel = window.getSelection?.().toString().trim();
    const quote = sel ? `> ${sel}\n\nТермин :: ` : `[[${currentBookMeta.metadata.title}]]\n\n`;
    closeOverlays();
    allNotesCache = await getAllNotes();
    const noteId = await openOrCreateNoteByTitle(currentBookMeta.metadata.title, quote);
    await openNotesView('reader-view', noteId);
  });
}

bindV30NotesEvents();


// ==================== v3.1 ADHD FLOW: SPOTLIGHT, AUTOSCROLL & STREAK ====================
let autoScrollRaf = null;
let autoScrollLastTs = 0;
let spotlightActiveEl = null;

function getTodayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function loadReadingStats() {
  try {
    return JSON.parse(localStorage.getItem('lumina_stats_v1') || '{}');
  } catch {
    return {};
  }
}

function recordChapterWordsRead(words) {
  if (!words || words < 20) return;
  const stats = loadReadingStats();
  const today = getTodayKey();
  if (stats.lastDay !== today) {
    const yest = new Date(Date.now() - 86_400_000);
    const yKey = `${yest.getFullYear()}-${String(yest.getMonth() + 1).padStart(2, '0')}-${String(yest.getDate()).padStart(2, '0')}`;
    stats.streak = stats.lastDay === yKey ? (stats.streak || 1) + 1 : 1;
    stats.todayWords = 0;
    stats.lastDay = today;
  }
  stats.todayWords = (stats.todayWords || 0) + words;
  try { localStorage.setItem('lumina_stats_v1', JSON.stringify(stats)); } catch {}
  renderDailyStreakPill();
  showToast(`🔥 Глава пройдена! Сегодня: ${stats.todayWords.toLocaleString('ru-RU')} сл.`);
}

function renderDailyStreakPill() {
  const pill = el('daily-streak-pill');
  if (!pill) return;
  const stats = loadReadingStats();
  const today = getTodayKey();
  const words = stats.lastDay === today ? (stats.todayWords || 0) : 0;
  const streak = stats.streak || 0;
  if (words === 0 && streak === 0) {
    pill.classList.add('hidden');
    return;
  }
  pill.classList.remove('hidden');
  pill.textContent = `🔥 ${words.toLocaleString('ru-RU')} сл. · ${streak} дн.`;
}

let spotlightNodes = [];
let spotlightIdx = 0;

function updateTunnelPacerUI() {
  const pacer = el('tunnel-pacer');
  if (!pacer) return;
  const show = Boolean(currentBookMeta && prefs.spotlight && !isPdfCanvasActive() && spotlightNodes.length > 0);
  pacer.classList.toggle('hidden', !show);
  if (show) {
    el('tunnel-counter').textContent = `${spotlightIdx + 1} / ${spotlightNodes.length}`;
  }
}

function setSpotlightElement(node, shouldCenter = false) {
  if (spotlightActiveEl) spotlightActiveEl.classList.remove('spotlight-active');
  spotlightActiveEl = node;
  if (spotlightActiveEl) {
    spotlightActiveEl.classList.add('spotlight-active');
    const foundIdx = spotlightNodes.indexOf(spotlightActiveEl);
    if (foundIdx !== -1) spotlightIdx = foundIdx;
    if (prefs.blurReveal) applyBlurRevealByNode(spotlightActiveEl);
    if (shouldCenter) {
      spotlightActiveEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      playTactileSound('reveal');
    }
  }
  updateTunnelPacerUI();
}

function initSpotlightTunnel() {
  const root = el('reader-content');
  spotlightNodes = root ? Array.from(root.querySelectorAll('p, blockquote, li, h2, h3')) : [];
  spotlightIdx = 0;
  spotlightActiveEl = null;
  if (prefs.spotlight && spotlightNodes.length > 0) {
    setSpotlightElement(spotlightNodes[0], false);
  } else {
    updateTunnelPacerUI();
  }
}

function initSpotlightFirstParagraph() {
  initSpotlightTunnel();
}

function stepSpotlight(delta) {
  if (!spotlightNodes.length) initSpotlightTunnel();
  if (!spotlightNodes.length) return;
  const nextIdx = Math.max(0, Math.min(spotlightNodes.length - 1, spotlightIdx + delta));
  if (nextIdx === spotlightIdx && delta > 0 && currentBookToc && currentChapterIdx + 1 < currentBookToc.chaptersMeta.length) {
    haptic(10);
    if (currentChapterWordCount > 20) recordChapterWordsRead(currentChapterWordCount);
    goToChapter(currentChapterIdx + 1);
    return;
  }
  spotlightIdx = nextIdx;
  haptic(5);
  setSpotlightElement(spotlightNodes[spotlightIdx], true);
  if (spotlightNodes.length > 1) {
    checkAntiZoneOutMilestone(spotlightIdx / (spotlightNodes.length - 1));
  }
}

function startAutoScroll() {
  stopAutoScroll();
  if (!prefs.autoScroll || !currentBookMeta) return;
  autoScrollLastTs = performance.now();
  const scrollEl = el('reader-scroll');

  function step(ts) {
    if (!prefs.autoScroll || !currentBookMeta) return;
    const dt = Math.min(0.1, (ts - autoScrollLastTs) / 1000);
    autoScrollLastTs = ts;
    const speed = prefs.autoScrollSpeed || 45;
    scrollEl.scrollTop += speed * dt;
    autoScrollRaf = requestAnimationFrame(step);
  }
  autoScrollRaf = requestAnimationFrame(step);
}

function stopAutoScroll() {
  if (autoScrollRaf) {
    cancelAnimationFrame(autoScrollRaf);
    autoScrollRaf = null;
  }
}

function bindV31FlowEvents() {
  renderDailyStreakPill();


  syncV31Controls();

  el('range-para-gap')?.addEventListener('input', (e) => {
    prefs.paraGap = Number(e.target.value);
    syncV31Controls();
    persistPrefs(false, true);
  });
  el('range-letter-sp')?.addEventListener('input', (e) => {
    prefs.letterSpacing = Number(e.target.value);
    syncV31Controls();
    persistPrefs(false, true);
  });
  el('toggle-spotlight')?.addEventListener('change', (e) => {
    prefs.spotlight = e.target.checked;
    syncV31Controls();
    persistPrefs(false, false);
    if (prefs.spotlight) initSpotlightFirstParagraph();
  });
  el('toggle-dialogues')?.addEventListener('change', (e) => {
    prefs.dialogues = e.target.checked;
    syncV31Controls();
    persistPrefs(true, false);
  });
  el('toggle-autoscroll')?.addEventListener('change', (e) => {
    prefs.autoScroll = e.target.checked;
    syncV31Controls();
    persistPrefs(false, false);
    if (prefs.autoScroll) startAutoScroll();
    else stopAutoScroll();
  });
  el('range-autoscroll-speed')?.addEventListener('input', (e) => {
    prefs.autoScrollSpeed = Number(e.target.value);
    syncV31Controls();
    persistPrefs(false, false);
  });

  // Tap a paragraph in Spotlight mode to illuminate it; tap while autoscrolling pauses it
  el('reader-content')?.addEventListener('click', (e) => {
    if (prefs.spotlight) {
      const p = e.target.closest('p, blockquote, li');
      if (p) setSpotlightElement(p);
    }
    if (prefs.autoScroll) {
      if (autoScrollRaf) {
        stopAutoScroll();
        showToast('Автопрокрутка на паузе');
      } else {
        startAutoScroll();
      }
    }
  });

  // Record completed chapter words when flipping forward
  el('btn-next-chapter')?.addEventListener('click', () => {
    if (currentChapterWordCount > 20) recordChapterWordsRead(currentChapterWordCount);
  }, true);
}

bindV31FlowEvents();


// ==================== v3.2 TIKTOK-STYLE VERTICAL SWIPE FEED ====================
let swipeActiveIndex = 0;
let swipeSlidesData = [];
let swipeObserver = null;

async function buildSwipeSlidesFromContent() {
  const root = el('reader-content');
  if (!root) return [];
  const children = Array.from(root.children);
  const slides = [];
  let bucketHtml = '';
  let bucketWords = 0;

  const flushBucket = () => {
    if (bucketHtml.trim()) {
      slides.push({ html: bucketHtml, isEnd: false });
      bucketHtml = '';
      bucketWords = 0;
    }
  };

  const pendingSplitSlides = [];
  const queueSplitChunk = (chunkText) => {
    const html = `<p>${escapeHtmlJs(chunkText.trim())}</p>`;
    const idx = slides.length;
    slides.push({ html, isEnd: false });
    pendingSplitSlides.push({ idx, html });
  };

  for (const node of children) {
    if (node.tagName === 'IMG' || node.querySelector?.('img')) {
      flushBucket();
      slides.push({ html: node.outerHTML, isEnd: false });
      continue;
    }
    const text = (node.innerText || '').trim();
    if (!text) continue;
    const words = text.split(/\s+/).filter(Boolean).length;

    // Split overly long single paragraphs cleanly at sentence boundaries (~55 words/card)
    if (words > 75 && node.tagName === 'P') {
      flushBucket();
      const sentences = text.match(/[^.!?…]+[.!?…]+(\s|$)|[^.!?…]+$/g) || [text];
      let chunk = '';
      let chunkW = 0;
      for (const s of sentences) {
        const sw = s.trim().split(/\s+/).filter(Boolean).length;
        if (chunkW > 0 && chunkW + sw > 60) {
          queueSplitChunk(chunk);
          chunk = s;
          chunkW = sw;
        } else {
          chunk += s;
          chunkW += sw;
        }
      }
      if (chunk.trim()) {
        queueSplitChunk(chunk);
      }
      continue;
    }

    if (bucketWords > 0 && bucketWords + words > 62) {
      flushBucket();
    }
    bucketHtml += node.outerHTML;
    bucketWords += words;
  }
  flushBucket();
  if (pendingSplitSlides.length && wasmReady && (prefs.bionicEnabled || prefs.dialogues || prefs.anchors)) {
    try {
      const sep = '<!--LUMINA_BATCH_SPLIT-->';
      const joined = pendingSplitSlides.map((p) => p.html).join(sep);
      const transformed = await callWorker('transform', {
        html: joined,
        bionic: Boolean(prefs.bionicEnabled),
        fixation: (prefs.bionicFixation ?? 45) / 100,
        saccade: prefs.bionicSaccade ?? 1,
        chunking: false,
        dialogues: Boolean(prefs.dialogues),
        anchors: Boolean(prefs.anchors),
      });
      const parts = transformed.split(sep);
      if (parts.length === pendingSplitSlides.length) {
        pendingSplitSlides.forEach((item, i) => {
          slides[item.idx].html = parts[i];
        });
      }
    } catch (_) {}
  }
  return slides;
}

async function openSwipeFeed(preserveIdx = null) {
  if (!currentBookMeta || !currentBookToc) return;
  if (isPdfCanvasActive()) {
    showToast('Для Свайп-ленты переключите PDF в режим «Текст»');
    return;
  }
  closeOverlays();

  swipeSlidesData = await buildSwipeSlidesFromContent();
  if (!swipeSlidesData.length) {
    showToast('В этой главе нет текста для ленты');
    return;
  }

  const track = el('swipe-track');
  track.innerHTML = '';
  const frag = document.createDocumentFragment();
  const totalCards = swipeSlidesData.length;

  swipeSparksThisRun = 0;
  updateSwipeFlowPill();
  swipeSparksMode = false;
  swipeSlidesData.forEach((item, idx) => {
    const slide = document.createElement('section');
    const isSpark = scoreSwipeCardSpark(item.html, idx);
    const isDlg = /^[\s\S]*?(?:<p[^>]*>\s*[—–-]|class="dialogue-line")/.test(item.html);
    const mood = isSpark ? 'spark' : isDlg ? 'dialogue' : 'deep';
    slide.className = 'swipe-slide' + (idx === 0 ? ' is-active' : '') + (isSpark ? ' is-spark' : '');
    slide.dataset.idx = String(idx);
    slide.dataset.spark = isSpark ? '1' : '0';
    slide.dataset.mood = mood;
    const badge = isSpark ? '<div class="swipe-spark-badge">✨ Сильная мысль</div>' : '';
    slide.innerHTML = `<div class="swipe-card-inner ${prefs.dialogues ? 'dialogues-on' : ''}">${badge}${item.html}</div>`;
    if (prefs.swipeSubtitles) prepareSwipeSubtitles(slide);
    frag.appendChild(slide);
  });
  el('btn-swipe-subtitles')?.classList.toggle('active', Boolean(prefs.swipeSubtitles));

  // Seamless End-of-Chapter Flow Card
  const hasNext = currentChapterIdx + 1 < currentBookToc.chaptersMeta.length;
  const endSlide = document.createElement('section');
  endSlide.className = 'swipe-slide';
  endSlide.dataset.idx = String(totalCards);
  endSlide.innerHTML = `
    <div class="swipe-card-inner swipe-end-card">
      <div class="swipe-end-emoji">🔥</div>
      <h3 class="swipe-end-title">Глава ${currentChapterIdx + 1} пройдена</h3>
      <div class="swipe-end-stats" id="swipe-end-stats">
        <span>📖 ~${currentChapterWordCount.toLocaleString('ru-RU')} слов</span>
        <span>🃏 ${totalCards} карточек</span>
      </div>
      ${hasNext
        ? '<button id="btn-swipe-next-ch" class="primary-pill-btn">Продолжить без паузы →</button>'
        : '<button id="btn-swipe-finish" class="primary-pill-btn">К библиотеке</button>'}
    </div>
  `;
  frag.appendChild(endSlide);
  track.appendChild(frag);

  el('btn-swipe-next-ch')?.addEventListener('click', async () => {
    haptic(10);
    if (currentChapterWordCount > 20) recordChapterWordsRead(currentChapterWordCount);
    await goToChapter(currentChapterIdx + 1);
    await openSwipeFeed();
  });
  el('btn-swipe-finish')?.addEventListener('click', () => {
    closeSwipeFeed();
    closeReader();
  });

  let computedStartIdx = 0;
  if (preserveIdx === null || preserveIdx === undefined) {
    const scrollEl = el('reader-scroll');
    const ratio = scrollEl ? Math.max(0, Math.min(1, scrollEl.scrollTop / Math.max(1, cachedMaxScroll))) : 0;
    computedStartIdx = Math.round(ratio * Math.max(0, totalCards - 1));
  } else {
    computedStartIdx = Number(preserveIdx) || 0;
  }
  const targetIdx = Math.max(0, Math.min(computedStartIdx, totalCards));
  swipeActiveIndex = targetIdx;
  el('swipe-feed-overlay').classList.remove('hidden');
  el('swipe-feed-overlay').setAttribute('aria-hidden', 'false');
  el('btn-swipe-bionic').classList.toggle('active', Boolean(prefs.bionicEnabled));
  el('btn-swipe-beeline')?.classList.toggle('active', Boolean(prefs.beelineEnabled));
  const targetSlide = track.querySelector(`.swipe-slide[data-idx="${targetIdx}"]`);
  if (targetSlide && targetIdx > 0) {
    track.querySelectorAll('.swipe-slide.is-active').forEach((s) => s.classList.remove('is-active'));
    targetSlide.classList.add('is-active');
    track.scrollTop = targetSlide.offsetTop;
  } else {
    track.scrollTop = 0;
  }
  updateSwipeHud(targetIdx, totalCards + 1);

  if (swipeObserver) swipeObserver.disconnect();
  swipeObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const idx = Number(entry.target.dataset.idx || 0);
          swipeActiveIndex = idx;
          track.querySelectorAll('.swipe-slide.is-active').forEach((s) => s.classList.remove('is-active'));
          entry.target.classList.add('is-active');
          if (prefs.beelineEnabled && wasmReady) {
            applyBeeLineToSwipeSlide(entry.target);
          }
          updateSwipeHud(idx, totalCards + 1);
          const amb = el('swipe-ambient-bg');
          if (amb && entry.target.dataset.mood) amb.dataset.mood = entry.target.dataset.mood;
          const isSparkSlide = entry.target.dataset.spark === '1';
          haptic(isSparkSlide ? [8, 25, 10] : 5);
          playTactileSound(isSparkSlide ? 'reveal' : 'step');
          if (swipeAutoActive) restartSwipeAutoCardTimer();
        }
      }
    },
    { root: track, threshold: 0.6 }
  );
  track.querySelectorAll('.swipe-slide').forEach((s) => swipeObserver.observe(s));
  if (prefs.beelineEnabled && wasmReady) {
    const firstSlide = track.querySelector('.swipe-slide');
    if (firstSlide) requestAnimationFrame(() => applyBeeLineToSwipeSlide(firstSlide));
  }
}

function updateSwipeHud(idx, total) {
  el('swipe-counter-pill').textContent = `${Math.min(idx + 1, total)} / ${total}`;
  const pct = total > 1 ? Math.round((idx / (total - 1)) * 100) : 100;
  el('swipe-vprogress-fill').style.height = `${pct}%`;
}

function closeSwipeFeed() {
  const overlay = el('swipe-feed-overlay');
  const wasOpen = overlay && !overlay.classList.contains('hidden');
  stopSwipeAutoPace();
  if (swipeObserver) {
    swipeObserver.disconnect();
    swipeObserver = null;
  }
  stopTts();
  if (overlay) {
    overlay.classList.add('hidden');
    overlay.setAttribute('aria-hidden', 'true');
  }
  if (wasOpen && currentBookMeta && swipeSlidesData.length > 0) {
    const ratio = Math.max(0, Math.min(1, swipeActiveIndex / Math.max(1, swipeSlidesData.length)));
    const scrollEl = el('reader-scroll');
    if (scrollEl) {
      refreshCachedMaxScroll();
      scrollEl.scrollTop = Math.round(cachedMaxScroll * ratio);
      lastScrollTop = scrollEl.scrollTop;
      updateMicroProgress(ratio);
    }
    currentBookMeta.lastScrollRatio = ratio;
    currentBookMeta.lastOpened = Date.now();
    updateBookMeta(currentBookMeta).catch(() => {});
  }
}

function getActiveSwipeCardText() {
  const slide = el('swipe-track')?.querySelector(`.swipe-slide[data-idx="${swipeActiveIndex}"]`);
  return (slide?.innerText || '').trim();
}

function bindV32SwipeEvents() {
  el('btn-open-swipe-feed')?.addEventListener('click', () => openSwipeFeed(null));
  el('btn-close-swipe')?.addEventListener('click', closeSwipeFeed);

  el('btn-swipe-like')?.addEventListener('click', () => {
    likeActiveSwipeCard(window.innerWidth * 0.5, window.innerHeight * 0.45);
  });

  el('btn-swipe-speak')?.addEventListener('click', () => {
    toggleSwipeKaraokeTts();
  });

  el('btn-swipe-bionic')?.addEventListener('click', async () => {
    haptic(6);
    const savedIdx = swipeActiveIndex;
    prefs.bionicEnabled = !prefs.bionicEnabled;
    await saveSettings(prefs).catch(() => {});
    applyPrefsToUI();
    await renderCurrentChapter(true);
    await openSwipeFeed(savedIdx);
  });

  el('btn-swipe-bm')?.addEventListener('click', async () => {
    if (!currentBookMeta || !currentBookToc) return;
    const quote = getActiveSwipeCardText().slice(0, 140);
    const ratio = swipeSlidesData.length > 0 ? Math.min(1, swipeActiveIndex / swipeSlidesData.length) : 0;
    const chTitle = currentBookToc.chaptersMeta[currentChapterIdx]?.title || `Глава ${currentChapterIdx + 1}`;
    await saveBookmark({
      id: `bm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      bookId: currentBookMeta.id,
      bookTitle: currentBookMeta.metadata.title,
      chapterIdx: currentChapterIdx,
      chapterTitle: chTitle,
      scrollRatio: ratio,
      quote,
      createdAt: Date.now(),
    });
    haptic(8);
    showToast('Закладка из ленты сохранена');
    renderBookmarksList();
  });

  // Desktop arrow/space navigation inside Swipe Feed
  window.addEventListener('keydown', (e) => {
    const ov = el('swipe-feed-overlay');
    if (!ov || ov.classList.contains('hidden') || isEditableTarget(e.target)) return;
    const track = el('swipe-track');
    if (e.key === 'Escape') { closeSwipeFeed(); return; }
    if (e.key === 'ArrowDown' || e.code === 'Space') {
      e.preventDefault();
      track.scrollBy({ top: track.clientHeight, behavior: 'smooth' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      track.scrollBy({ top: -track.clientHeight, behavior: 'smooth' });
    }
  });
}

bindV32SwipeEvents();


function applyBeeLineToSwipeSlide(slideEl) {
  if (!slideEl || slideEl.dataset.blDone || !wasmReady || !prefs.beelineEnabled) return;
  const inner = slideEl.querySelector('.swipe-card-inner:not(.swipe-end-card)');
  if (!inner) return;
  slideEl.dataset.blDone = '1';

  const blocks = Array.from(inner.querySelectorAll('p, blockquote, li, h1, h2, h3, h4'));
  const targets = blocks.length ? blocks : [inner];
  targets.forEach((b) => wrapBlockWords(b));

  requestAnimationFrame(() => {
    const words = Array.from(inner.querySelectorAll('.bl-word'));
    if (!words.length) return;

    const lines = [];
    let curLine = [];
    let lastTop = null;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const rect = w.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (lastTop === null || Math.abs(rect.top - lastTop) <= 8) {
        curLine.push({ el: w, left: rect.left, right: rect.right });
        if (lastTop === null) lastTop = rect.top;
      } else {
        lines.push(curLine);
        curLine = [{ el: w, left: rect.left, right: rect.right }];
        lastTop = rect.top;
      }
    }
    if (curLine.length) lines.push(curLine);

    const flatEls = [];
    const lineIdxArr = [];
    const progArr = [];
    lines.forEach((line, lIdx) => {
      const minLeft = line[0].left;
      const spanW = Math.max(1, line[line.length - 1].right - minLeft);
      line.forEach((item) => {
        flatEls.push(item.el);
        lineIdxArr.push(lIdx);
        progArr.push(Math.max(0, Math.min(1, ((item.left + item.right) * 0.5 - minLeft) / spanW)));
      });
    });

    if (!flatEls.length) return;
    paintBeeLineWordsSync(flatEls, lineIdxArr, progArr, prefs.beelinePalette, isEffectiveDarkMode());
  });
}

el('btn-swipe-beeline')?.addEventListener('click', async () => {
  haptic(6);
  prefs.beelineEnabled = !prefs.beelineEnabled;
  await saveSettings(prefs).catch(() => {});
  applyPrefsToUI();
  el('btn-swipe-beeline').classList.toggle('active', Boolean(prefs.beelineEnabled));
  const track = el('swipe-track');
  if (prefs.beelineEnabled) {
    const active = track?.querySelector('.swipe-slide.is-active');
    if (active) {
      delete active.dataset.blDone;
      applyBeeLineToSwipeSlide(active);
    }
  } else {
    track?.querySelectorAll('.swipe-slide').forEach((s) => {
      delete s.dataset.blDone;
      s.querySelectorAll('.bl-word').forEach((w) => { w.style.color = ''; });
    });
  }
});


// ==================== v4.0.0 ADHD DEEP FOCUS ENGINE ====================
const ADHD_PRESETS = {
  trance: {
    theme: 'amoled',
    autoTheme: false,
    warmth: 18,
    brightness: 90,
    font: 'lexend',
    fontSize: 20,
    lineHeight: 1.85,
    maxWidth: 650,
    paraGap: 1.35,
    letterSpacing: 0.2,
    wordSpacing: 0.06,
    chunking: true,
    anchors: true,
    bionicEnabled: false,
    beelineEnabled: false,
    focusRuler: false,
    spotlight: true,
    blurReveal: true,
    tactileAudio: true,
    antiZoneOut: false,
    noiseMode: 'velvet',
    activePreset: 'trance',
  },
  deep: {
    font: 'plexsans',
    fontSize: 19,
    lineHeight: 1.82,
    maxWidth: 660,
    paraGap: 1.3,
    letterSpacing: 0.2,
    wordSpacing: 0.06,
    theme: 'sepia',
    autoTheme: false,
    warmth: 10,
    brightness: 100,
    chunking: true,
    anchors: true,
    bionicEnabled: true,
    bionicFixation: 40,
    bionicSaccade: 1,
    beelineEnabled: false,
    focusRuler: false,
    spotlight: true,
    dialogues: true,
    antiZoneOut: true,
    activePreset: 'deep',
  },
  flow: {
    font: 'lexend',
    fontSize: 19,
    lineHeight: 1.75,
    maxWidth: 700,
    paraGap: 1.15,
    letterSpacing: 0,
    wordSpacing: 0.04,
    chunking: true,
    anchors: true,
    bionicEnabled: true,
    bionicFixation: 40,
    bionicSaccade: 2,
    beelineEnabled: true,
    focusRuler: true,
    spotlight: false,
    antiZoneOut: false,
    activePreset: 'flow',
  },
  night: {
    theme: 'amoled',
    autoTheme: false,
    warmth: 28,
    brightness: 84,
    font: 'atkinson',
    fontSize: 19,
    lineHeight: 1.8,
    paraGap: 1.25,
    letterSpacing: 0.2,
    wordSpacing: 0.04,
    chunking: true,
    anchors: false,
    bionicEnabled: false,
    beelineEnabled: false,
    focusRuler: false,
    spotlight: true,
    antiZoneOut: false,
    activePreset: 'night',
  },
  classic: {
    theme: 'paper',
    autoTheme: false,
    font: 'literata',
    fontSize: 19,
    lineHeight: 1.72,
    maxWidth: 720,
    paraGap: 1.05,
    letterSpacing: 0,
    wordSpacing: 0,
    warmth: 0,
    brightness: 100,
    chunking: false,
    anchors: false,
    bionicEnabled: false,
    beelineEnabled: false,
    focusRuler: false,
    spotlight: false,
    dialogues: false,
    antiZoneOut: false,
    activePreset: 'classic',
  },
};

function applyAdhdPreset(presetKey) {
  const preset = ADHD_PRESETS[presetKey];
  if (!preset) return;
  haptic(10);
  Object.assign(prefs, preset);
  persistPrefs(true, true);
  if (prefs.spotlight) setTimeout(initSpotlightTunnel, 60);
  else updateTunnelPacerUI();
  if (presetKey === 'trance') {
    updateBackgroundNoise();
  } else if (presetKey === 'classic') {
    prefs.blurReveal = false;
    prefs.tactileAudio = false;
    prefs.noiseMode = 'off';
    updateBackgroundNoise();
  }
  initBlurReveal();
  const names = {
    trance: '🔥 Магнитный транс включён (Интрига + Бархат 40Hz)',
    deep: '🧠 Режим «Сложный текст» включён',
    flow: '⚡ Режим «Турбо-поток» включён',
    night: '🌙 Ночной антистресс включён',
    classic: '📖 Классический режим восстановлен',
  };
  showToast(names[presetKey] || 'Пресет применён');
}

function toggleQuickDeepFocus() {
  if (prefs.activePreset === 'deep' || prefs.activePreset === 'flow') {
    applyAdhdPreset('classic');
  } else {
    applyAdhdPreset('deep');
  }
}

function renderChapterDensityBar(contentEl, plainText) {
  const bar = el('chapter-density-bar');
  if (!bar) return;
  if (!plainText || currentChapterWordCount < 40) {
    bar.classList.add('hidden');
    return;
  }
  const paraCount = contentEl.querySelectorAll('p, blockquote, li').length || 1;
  const sentences = Math.max(1, (plainText.match(/[.!?…]+/g) || []).length);
  const avgWordsPerSentence = currentChapterWordCount / sentences;
  const mins = Math.max(1, Math.ceil(currentChapterWordCount / 210));
  const isDense = avgWordsPerSentence >= 18 || currentChapterWordCount >= 1400;
  const densityLabel = avgWordsPerSentence >= 18
    ? 'Плотный / сложный текст'
    : avgWordsPerSentence >= 12
      ? 'Средняя плотность'
      : 'Лёгкий текст';

  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div>
      <span class="density-tag ${isDense ? 'is-dense' : ''}">${densityLabel}</span>
      <span> · ~${mins} мин · ${paraCount} абз.</span>
    </div>
    ${isDense && prefs.activePreset !== 'deep'
      ? '<button id="btn-density-deep" class="density-cta-btn" type="button">🧠 Включить режим сложного текста</button>'
      : ''}
  `;
  el('btn-density-deep')?.addEventListener('click', () => applyAdhdPreset('deep'));
}

// Anti-Zone-Out Active Recall Milestones (25% / 50% / 75%)
const reachedMilestones = new Set();
let activeCheckpointPct = 0;

function resetChapterMilestones() {
  reachedMilestones.clear();
  hideCheckpointCard();
}

function hideCheckpointCard() {
  el('checkpoint-card')?.classList.add('hidden');
}

function checkAntiZoneOutMilestone(ratio) {
  if (!prefs.antiZoneOut || !currentBookMeta || currentChapterWordCount < 250 || isPdfCanvasActive()) return;
  const pct = Math.round(ratio * 100);
  for (const mark of [25, 50, 75]) {
    if (pct >= mark && !reachedMilestones.has(mark)) {
      reachedMilestones.add(mark);
      activeCheckpointPct = mark;
      const card = el('checkpoint-card');
      if (card) {
        el('checkpoint-title').textContent = `🎯 Стоп-кадр (${mark}% главы)`;
        if (el('checkpoint-input')) el('checkpoint-input').value = '';
        card.classList.remove('hidden');
        haptic(8);
      }
      break;
    }
  }
}

function bindV40AdhdEvents() {
  el('btn-quick-focus')?.addEventListener('click', toggleQuickDeepFocus);

  document.querySelectorAll('#adhd-preset-group button').forEach((btn) => {
    btn.addEventListener('click', () => applyAdhdPreset(btn.dataset.preset));
  });

  el('range-word-sp')?.addEventListener('input', (e) => {
    prefs.wordSpacing = Number(e.target.value);
    prefs.activePreset = 'custom';
    el('val-word-sp').textContent = `${prefs.wordSpacing.toFixed(2)}em`;
    document.documentElement.style.setProperty(
      '--reader-word-spacing',
      prefs.wordSpacing > 0 ? `${prefs.wordSpacing}em` : 'normal'
    );
    schedulePrefsSave();
    scheduleBeeLineRelayout();
  });

  el('toggle-anchors')?.addEventListener('change', (e) => {
    prefs.anchors = e.target.checked;
    prefs.activePreset = 'custom';
    persistPrefs(true, false);
  });

  el('toggle-anti-zoneout')?.addEventListener('change', (e) => {
    prefs.antiZoneOut = e.target.checked;
    prefs.activePreset = 'custom';
    persistPrefs(false, false);
    if (!prefs.antiZoneOut) hideCheckpointCard();
  });

  // Guided Spotlight Tunnel Pacer buttons
  el('btn-tunnel-prev')?.addEventListener('click', () => stepSpotlight(-1));
  el('btn-tunnel-next')?.addEventListener('click', () => stepSpotlight(1));

  // Selection Popover: 1-tap "Find term in book"
  el('btn-sel-search')?.addEventListener('click', () => {
    const sel = window.getSelection?.().toString().trim();
    if (!sel) return;
    hideSelectionPopover();
    window.getSelection?.().removeAllRanges();
    openSearchModal();
    const inp = el('book-search-input');
    if (inp) {
      inp.value = sel.slice(0, 60);
      runBookSearch();
    }
  });

  // Anti-Zone-Out Checkpoint Card actions
  el('btn-checkpoint-skip')?.addEventListener('click', hideCheckpointCard);
  el('btn-checkpoint-ok')?.addEventListener('click', () => {
    haptic(6);
    hideCheckpointCard();
    showToast(`🔥 Отлично! ${activeCheckpointPct}% главы пройдено осознанно`);
  });
  el('btn-checkpoint-save')?.addEventListener('click', async () => {
    const noteText = (el('checkpoint-input')?.value || '').trim();
    hideCheckpointCard();
    if (!noteText || !currentBookMeta) {
      showToast(`🔥 ${activeCheckpointPct}% главы зафиксировано`);
      return;
    }
    const chTitle = currentBookToc?.chaptersMeta?.[currentChapterIdx]?.title || `Глава ${currentChapterIdx + 1}`;
    allNotesCache = await getAllNotes();
    await openOrCreateNoteByTitle(
      currentBookMeta.metadata.title,
      `- **${chTitle} (${activeCheckpointPct}%)**: ${noteText}`,
      { silent: true }
    );
    haptic(10);
    showToast('📝 Мысль сохранена в заметки книги!');
  });
  el('checkpoint-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') el('btn-checkpoint-save')?.click();
  });
}

bindV40AdhdEvents();

// ==================== v5.0 SENSORY IMMERSION & MAGNETIC FLOW ENGINE ====================

// 1. ASMR Tactile Micro-Audio (soft low-passed procedural synth — zero arcade beeps)
function playTactileSound(kind = 'step') {
  if (!prefs.tactileAudio) return;
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    if (!audioCtx) audioCtx = new AudioContextClass();
    if (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') {
      audioCtx.resume().catch(() => {});
    }
    const now = audioCtx.currentTime;

    if (kind === 'step' || kind === 'reveal') {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      const filter = audioCtx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(kind === 'reveal' ? 340 : 210, now);
      osc.type = 'sine';
      osc.frequency.setValueAtTime(kind === 'reveal' ? 115 : 88, now);
      osc.frequency.exponentialRampToValueAtTime(42, now + 0.065);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(kind === 'reveal' ? 0.085 : 0.055, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.075);
      osc.connect(filter);
      filter.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.085);
      return;
    }

    if (kind === 'spark') {
      const freqs = [261.63, 329.63, 392.0, 587.33];
      freqs.forEach((f, idx) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        const filter = audioCtx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(1100, now);
        osc.type = 'sine';
        const t0 = now + idx * 0.028;
        osc.frequency.setValueAtTime(f, t0);
        gain.gain.setValueAtTime(0.0008, t0);
        gain.gain.linearRampToValueAtTime(0.032, t0 + 0.035);
        gain.gain.exponentialRampToValueAtTime(0.0006, t0 + 0.38);
        osc.connect(filter);
        filter.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.42);
      });
    }
  } catch (_) {}
}

// 2. Blur-Reveal ("Интрига") Anticipation Engine
let blurRevealNodes = [];
let blurRevealIdx = 0;

function initBlurReveal() {
  const root = el('reader-content');
  if (!root) return;
  const active = Boolean(prefs.blurReveal && currentBookMeta && !isPdfCanvasActive());
  root.classList.toggle('blur-reveal-on', active);
  el('cinema-vignette')?.classList.toggle('hidden', !(currentBookMeta && (prefs.activePreset === 'trance' || prefs.blurReveal)));

  blurRevealNodes.forEach((n) => n.classList.remove('br-ahead', 'br-active', 'br-read'));
  if (!active) {
    blurRevealNodes = [];
    return;
  }
  blurRevealNodes = Array.from(root.querySelectorAll('p, blockquote, li')).filter(
    (n) => (n.textContent || '').trim().length > 12
  );
  if (!blurRevealNodes.length) return;

  applyBlurRevealIndex(0);

  blurRevealNodes.forEach((node, idx) => {
    if (node.dataset.brBound) return;
    node.dataset.brBound = '1';
    node.addEventListener('click', (e) => {
      if (!prefs.blurReveal) return;
      if (node.classList.contains('br-ahead')) {
        e.stopPropagation();
        applyBlurRevealIndex(idx);
        if (prefs.spotlight) setSpotlightElement(node, false);
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        haptic(6);
        playTactileSound('reveal');
      }
    });
  });
}

function applyBlurRevealIndex(idx) {
  if (!blurRevealNodes.length) return;
  blurRevealIdx = Math.max(0, Math.min(blurRevealNodes.length - 1, idx));
  blurRevealNodes.forEach((n, i) => {
    n.classList.toggle('br-read', i < blurRevealIdx);
    n.classList.toggle('br-active', i === blurRevealIdx);
    n.classList.toggle('br-ahead', i > blurRevealIdx);
  });
}

function applyBlurRevealByNode(node) {
  if (!blurRevealNodes.length || !node) return;
  const idx = blurRevealNodes.indexOf(node);
  if (idx !== -1) applyBlurRevealIndex(idx);
}

// 3. Silent Flow-State Momentum Aura & Tab-Switch Lock-In
let flowStreakSec = 0;
let flowTickInterval = null;
let flowHiddenAt = 0;

function startFlowTracker() {
  stopFlowTracker();
  if (!currentBookMeta) return;
  flowStreakSec = 0;
  el('flow-aura-bar')?.classList.remove('hidden');
  el('flow-aura-pill')?.classList.remove('hidden');
  renderFlowAura();
  flowTickInterval = setInterval(() => {
    if (!currentBookMeta || document.hidden) return;
    flowStreakSec++;
    renderFlowAura();
  }, 1000);
}

function stopFlowTracker() {
  clearInterval(flowTickInterval);
  flowTickInterval = null;
  flowStreakSec = 0;
  el('flow-aura-bar')?.classList.add('hidden');
  el('flow-aura-pill')?.classList.add('hidden');
}

function renderFlowAura() {
  const bar = el('flow-aura-bar');
  const fill = el('flow-aura-fill');
  const pill = el('flow-aura-pill');
  const txt = el('flow-aura-text');
  if (!bar || !fill || !pill || !txt) return;
  const heat = flowStreakSec >= 480 ? 3 : flowStreakSec >= 240 ? 2 : flowStreakSec >= 90 ? 1 : 0;
  const pct = Math.min(100, Math.round((flowStreakSec / 600) * 100));
  bar.dataset.heat = String(heat);
  pill.dataset.heat = String(heat);
  fill.style.width = `${Math.max(4, pct)}%`;
  const m = Math.floor(flowStreakSec / 60);
  const s = String(flowStreakSec % 60).padStart(2, '0');
  const label = heat >= 3 ? 'Глубокий транс' : heat >= 2 ? 'В потоке' : 'Поток';
  txt.textContent = `${label} · ${m}:${s}`;
}

document.addEventListener('visibilitychange', () => {
  if (!currentBookMeta) return;
  if (document.hidden) {
    flowHiddenAt = Date.now();
  } else {
    if (prefs.wakeLock) acquireWakeLock();
    if (flowHiddenAt > 0) {
      const awaySec = (Date.now() - flowHiddenAt) / 1000;
      flowHiddenAt = 0;
      if (awaySec >= 6 && flowStreakSec >= 30) {
        flowStreakSec = Math.floor(flowStreakSec * 0.25);
        renderFlowAura();
      }
    }
  }
});

// 4. Swipe Feed v2: Variable-Reward Spark Scoring, Double-Tap Heart & Stories Auto-Flow
let swipeSparksThisRun = 0;
let swipeAutoActive = false;
let swipeAutoRaf = null;
let swipeAutoPaused = false;
let swipeAutoStartTs = 0;
let swipeAutoElapsedMs = 0;
let swipeAutoDurationMs = 7000;
let lastSwipeTapTs = 0;

function scoreSwipeCardSpark(html, idx) {
  if (idx === 0) return false;
  const anchors = (html.match(/class="anchor-logic"/g) || []).length;
  const plain = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (plain.length < 45 || plain.length > 420) return false;
  let score = anchors * 2;
  if (/[—–]/.test(plain)) score += 1;
  if (/[?!]/.test(plain)) score += 1;
  if (/[«»"“”]/.test(plain)) score += 1;
  if (plain.length >= 65 && plain.length <= 220) score += 1;
  return score >= 4 && (idx % 3 !== 0 || score >= 6);
}

function updateSwipeFlowPill() {
  const pill = el('swipe-flow-pill');
  if (!pill) return;
  if (swipeSparksThisRun > 0) {
    pill.classList.remove('hidden');
    pill.textContent = `🔥 ${swipeSparksThisRun} ${swipeSparksThisRun === 1 ? 'искра' : swipeSparksThisRun < 5 ? 'искры' : 'искр'}`;
  } else {
    pill.classList.add('hidden');
  }
}

function spawnSwipeHeartBurst(clientX, clientY) {
  const layer = el('swipe-heart-layer');
  if (!layer) return;
  const heart = document.createElement('div');
  heart.className = 'swipe-heart-burst';
  heart.textContent = '❤️';
  heart.style.left = `${clientX}px`;
  heart.style.top = `${clientY}px`;
  layer.appendChild(heart);
  setTimeout(() => heart.remove(), 820);
}

async function likeActiveSwipeCard(burstX = null, burstY = null) {
  const text = getActiveSwipeCardText();
  if (!text || !currentBookMeta) return;
  if (burstX !== null && burstY !== null) spawnSwipeHeartBurst(burstX, burstY);
  haptic([10, 35, 14]);
  playTactileSound('spark');
  swipeSparksThisRun++;
  updateSwipeFlowPill();
  if (!allNotesCache || !allNotesCache.length) allNotesCache = await getAllNotes();
  await openOrCreateNoteByTitle(currentBookMeta.metadata.title, `> 🔥 ${text}`, { silent: true });
  showToast('❤️ Искра сохранена в заметки книги');
}

function stopSwipeAutoPace() {
  swipeAutoActive = false;
  swipeAutoPaused = false;
  if (swipeAutoRaf) cancelAnimationFrame(swipeAutoRaf);
  swipeAutoRaf = null;
  el('btn-swipe-auto')?.classList.remove('active');
  el('swipe-auto-bar')?.classList.add('hidden');
  if (el('swipe-auto-fill')) el('swipe-auto-fill').style.width = '0%';
}

function restartSwipeAutoCardTimer() {
  if (!swipeAutoActive) return;
  if (swipeAutoRaf) cancelAnimationFrame(swipeAutoRaf);
  const text = getActiveSwipeCardText();
  const words = Math.max(10, text.split(/\s+/).filter(Boolean).length);
  const wpm = Math.max(150, Number(prefs.rsvpWpm) || 260);
  swipeAutoDurationMs = Math.max(3200, Math.min(18000, Math.round((words / wpm) * 60000)));
  swipeAutoElapsedMs = 0;
  swipeAutoStartTs = performance.now();

  const tick = (now) => {
    if (!swipeAutoActive) return;
    if (!swipeAutoPaused) {
      swipeAutoElapsedMs = now - swipeAutoStartTs;
      const ratio = Math.min(1, swipeAutoElapsedMs / swipeAutoDurationMs);
      if (el('swipe-auto-fill')) el('swipe-auto-fill').style.width = `${(ratio * 100).toFixed(1)}%`;
      if (ratio >= 1) {
        const track = el('swipe-track');
        const nextSlide = track?.querySelector(`.swipe-slide[data-idx="${swipeActiveIndex + 1}"]`);
        if (nextSlide) {
          nextSlide.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        } else {
          stopSwipeAutoPace();
          return;
        }
      }
    } else {
      swipeAutoStartTs = now - swipeAutoElapsedMs;
    }
    swipeAutoRaf = requestAnimationFrame(tick);
  };
  swipeAutoRaf = requestAnimationFrame(tick);
}

// 5. Zero-Friction Re-Entry Context Card ("На чём ты остановился")
function hideReentryCard() {
  el('reentry-card')?.classList.add('hidden');
}

async function maybeShowReentryCard(meta) {
  hideReentryCard();
  if (!meta) return;
  const hoursAway = meta.lastOpened ? (Date.now() - meta.lastOpened) / 3600000 : 0;
  if (hoursAway < 2 || (!meta.lastChapter && (meta.lastScrollRatio || 0) < 0.04)) return;
  try {
    allNotesCache = await getAllNotes();
    const bookNote = allNotesCache.find(
      (n) => (n.title || '').trim().toLowerCase() === (meta.metadata?.title || '').trim().toLowerCase()
    );
    let snippet = '';
    if (bookNote?.content) {
      const lines = bookNote.content.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('>') || l.startsWith('- '));
      if (lines.length) snippet = lines[lines.length - 1].replace(/^[>\-\s]+/, '').slice(0, 200);
    }
    if (!snippet) {
      const chIdx = meta.lastChapter || 0;
      const chTitle = currentBookToc?.chaptersMeta?.[chIdx]?.title || `Глава ${chIdx + 1}`;
      const pct = Math.round((meta.lastScrollRatio || 0) * 100);
      snippet = `${chTitle} · ${pct}% главы — вернись в ритм с того же места.`;
    }
    if (el('reentry-quote')) el('reentry-quote').textContent = snippet;
    el('reentry-card')?.classList.remove('hidden');
  } catch (_) {}
}

// 6. Bind v5.0 Events
function bindV50SensoryEvents() {
  el('btn-quick-swipe')?.addEventListener('click', () => openSwipeFeed(null));

  el('toggle-blur-reveal')?.addEventListener('change', (e) => {
    prefs.blurReveal = e.target.checked;
    prefs.activePreset = 'custom';
    persistPrefs(false, false);
    initBlurReveal();
  });

  el('toggle-tactile-audio')?.addEventListener('change', (e) => {
    prefs.tactileAudio = e.target.checked;
    prefs.activePreset = 'custom';
    persistPrefs(false, false);
    if (prefs.tactileAudio) playTactileSound('spark');
  });

  const saveEmotionalReaction = async (emoji, label) => {
    const sel = window.getSelection?.().toString().trim();
    if (!sel || !currentBookMeta) return;
    hideSelectionPopover();
    window.getSelection?.().removeAllRanges();
    haptic([10, 30, 12]);
    playTactileSound('spark');
    if (!allNotesCache || !allNotesCache.length) allNotesCache = await getAllNotes();
    await openOrCreateNoteByTitle(currentBookMeta.metadata.title, `> ${emoji} ${sel}`, { silent: true });
    showToast(`${emoji} ${label} — сохранено в заметки`);
  };
  el('btn-sel-fire')?.addEventListener('click', () => saveEmotionalReaction('🔥', 'Сильная мысль'));
  el('btn-sel-spark')?.addEventListener('click', () => saveEmotionalReaction('⚡', 'Спорный тезис'));

  const track = el('swipe-track');
  track?.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    const now = Date.now();
    if (now - lastSwipeTapTs < 310) {
      lastSwipeTapTs = 0;
      likeActiveSwipeCard(e.clientX, e.clientY);
    } else {
      lastSwipeTapTs = now;
    }
  });
  track?.addEventListener('pointerdown', (e) => {
    if (swipeAutoActive && !e.target.closest('button')) swipeAutoPaused = true;
  });
  const resumeAuto = () => { swipeAutoPaused = false; };
  track?.addEventListener('pointerup', resumeAuto);
  track?.addEventListener('pointercancel', resumeAuto);

  el('btn-swipe-auto')?.addEventListener('click', () => {
    if (swipeAutoActive) {
      stopSwipeAutoPace();
      showToast('Авто-поток на паузе');
    } else {
      swipeAutoActive = true;
      el('btn-swipe-auto')?.classList.add('active');
      el('swipe-auto-bar')?.classList.remove('hidden');
      haptic(8);
      playTactileSound('reveal');
      restartSwipeAutoCardTimer();
      showToast('▶ Авто-поток включён (удержание экрана = пауза)');
    }
  });

  el('btn-reentry-close')?.addEventListener('click', hideReentryCard);
  el('btn-reentry-ok')?.addEventListener('click', hideReentryCard);
  el('btn-reentry-swipe')?.addEventListener('click', () => {
    hideReentryCard();
    openSwipeFeed(null);
  });

  document.addEventListener('keydown', (e) => {
    if (!currentBookMeta || e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;
    if (e.key.toLowerCase() === 'f' && el('swipe-feed-overlay')?.classList.contains('hidden')) {
      e.preventDefault();
      openSwipeFeed(null);
    }
  });
}

bindV50SensoryEvents();

// ==================== v6.0 ZEIGARNIK, KARAOKE TTS, SUBTITLES, SPARKS FEED & GHOST PACER ====================

// 1. Zeigarnik Cliffhanger Extractor (saves next sharp hook ahead of current position)
function computeUpcomingCliffhanger(scrollRatio) {
  const root = el('reader-content');
  if (!root || isPdfCanvasActive()) return '';
  const nodes = Array.from(root.querySelectorAll('p, blockquote'));
  if (nodes.length < 4) return '';
  const startIdx = Math.min(nodes.length - 1, Math.max(1, Math.floor(scrollRatio * nodes.length) + 1));
  const candidates = nodes.slice(startIdx, startIdx + 12);
  let best = '';
  let bestScore = -1;
  for (const n of candidates) {
    const txt = (n.innerText || '').replace(/\s+/g, ' ').trim();
    if (txt.length < 40 || txt.length > 260) continue;
    let score = 0;
    if (/[?!—]/.test(txt)) score += 2;
    if (n.querySelector('.anchor-logic')) score += 2;
    if (txt.length >= 60 && txt.length <= 150) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = txt;
    }
  }
  if (!best && candidates[0]) {
    best = (candidates[0].innerText || '').replace(/\s+/g, ' ').trim();
  }
  return best ? (best.length > 125 ? best.slice(0, 122).trim() + '…' : best) : '';
}

// 2. Ghost Pacer ("Призрак темпа")
let ghostStartTime = 0;
let ghostStartRatio = 0;
let ghostBestRatePerMin = 0; // chapter ratio per minute

function startGhostPacerSession(meta) {
  ghostStartTime = Date.now();
  ghostStartRatio = meta?.lastScrollRatio || 0;
  ghostBestRatePerMin = meta?.bestPaceRate || 0;
  el('ghost-pacer-dot')?.classList.toggle('hidden', !(ghostBestRatePerMin > 0.005));
}

function stopGhostPacerSession() {
  ghostStartTime = 0;
  el('ghost-pacer-dot')?.classList.add('hidden');
}

function saveGhostPaceIfBetter() {
  if (!currentBookMeta || !ghostStartTime) return;
  const mins = (Date.now() - ghostStartTime) / 60000;
  const delta = (currentBookMeta.lastScrollRatio || 0) - ghostStartRatio;
  if (mins >= 1.5 && delta > 0.03) {
    const rate = delta / mins;
    if (rate > (currentBookMeta.bestPaceRate || 0) && rate < 0.8) {
      currentBookMeta.bestPaceRate = rate;
    }
  }
}

function updateGhostPacerUI(chapterRatio, totalChapters) {
  const dot = el('ghost-pacer-dot');
  if (!dot || !ghostStartTime || ghostBestRatePerMin <= 0.005) {
    dot?.classList.add('hidden');
    return;
  }
  const mins = (Date.now() - ghostStartTime) / 60000;
  const ghostChapterRatio = Math.min(1, ghostStartRatio + ghostBestRatePerMin * mins);
  const ghostOverall = Math.max(1, Math.min(100, ((currentChapterIdx + ghostChapterRatio) / Math.max(1, totalChapters)) * 100));
  dot.classList.remove('hidden');
  dot.style.left = `${ghostOverall}%`;
}

// 3. Swipe Feed "Subtitles" (phrase-by-phrase reveal inside card)
function prepareSwipeSubtitles(slide) {
  const inner = slide.querySelector('.swipe-card-inner');
  if (!inner || inner.dataset.subReady) return;
  inner.dataset.subReady = '1';
  const blocks = inner.querySelectorAll('p, blockquote, li');
  let sentCount = 0;
  blocks.forEach((b) => {
    const text = (b.innerText || '').trim();
    if (!text) return;
    const parts = text.match(/[^.!?…]+[.!?…]+(\s|$)|[^.!?…]+$/g) || [text];
    if (parts.length <= 1 && blocks.length <= 1) return;
    b.innerHTML = parts.map((p) => `<span class="swipe-sub-sent">${escapeHtmlJs(p)}</span>`).join('');
  });
  const allSents = Array.from(inner.querySelectorAll('.swipe-sub-sent'));
  sentCount = allSents.length;
  if (sentCount > 1) {
    slide.dataset.subIdx = '0';
    allSents.forEach((s, i) => {
      s.classList.toggle('is-current-phrase', i === 0);
      s.classList.toggle('is-hidden-phrase', i > 0);
    });
    const hint = document.createElement('div');
    hint.className = 'swipe-sub-hint';
    hint.textContent = 'Тапни, чтобы открыть следующую фразу';
    inner.appendChild(hint);
  }
}

function advanceSwipeSubtitle(slide) {
  if (!prefs.swipeSubtitles || !slide) return false;
  const sents = Array.from(slide.querySelectorAll('.swipe-sub-sent'));
  if (sents.length <= 1) return false;
  const cur = Number(slide.dataset.subIdx || 0);
  if (cur + 1 >= sents.length) return false;
  const next = cur + 1;
  slide.dataset.subIdx = String(next);
  sents.forEach((s, i) => {
    s.classList.toggle('is-past-phrase', i < next);
    s.classList.toggle('is-current-phrase', i === next);
    s.classList.toggle('is-hidden-phrase', i > next);
  });
  if (next + 1 >= sents.length) slide.querySelector('.swipe-sub-hint')?.remove();
  haptic(4);
  playTactileSound('step');
  return true;
}

// 4. Live Karaoke TTS + Auto-Flip in Swipe Feed
let swipeTtsPlaying = false;

function toggleSwipeKaraokeTts() {
  if (!('speechSynthesis' in window)) {
    showToast('Озвучка не поддерживается браузером');
    return;
  }
  if (swipeTtsPlaying) {
    stopTts();
    return;
  }
  swipeTtsPlaying = true;
  el('btn-swipe-speak')?.classList.add('active');
  setNoiseDucking(true);
  speakSwipeCardIndex(swipeActiveIndex);
}

function speakSwipeCardIndex(cardIdx) {
  if (!swipeTtsPlaying) return;
  const track = el('swipe-track');
  const slide = track?.querySelector(`.swipe-slide[data-idx="${cardIdx}"]`);
  if (!slide || slide.querySelector('.swipe-end-card')) {
    stopTts();
    return;
  }
  const inner = slide.querySelector('.swipe-card-inner');
  if (!inner) { stopTts(); return; }

  // Wrap sentences in .tts-sent spans if not yet wrapped
  let sentEls = Array.from(inner.querySelectorAll('.tts-sent, .swipe-sub-sent'));
  if (!sentEls.length) {
    inner.querySelectorAll('p, blockquote, li').forEach((b) => {
      const txt = (b.innerText || '').trim();
      if (!txt) return;
      const parts = txt.match(/[^.!?…]+[.!?…]+(\s|$)|[^.!?…]+$/g) || [txt];
      b.innerHTML = parts.map((p) => `<span class="tts-sent">${escapeHtmlJs(p)}</span>`).join('');
    });
    sentEls = Array.from(inner.querySelectorAll('.tts-sent'));
  }

  if (!sentEls.length) {
    const raw = (inner.innerText || '').trim();
    if (!raw) { stopTts(); return; }
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(raw);
    u.rate = prefs.ttsRate ?? 1.0;
    u.lang = /[а-яА-ЯёЁ]/.test(raw.slice(0, 120)) ? 'ru-RU' : 'en-US';
    u.onend = () => {
      if (!swipeTtsPlaying) return;
      const next = track?.querySelector(`.swipe-slide[data-idx="${cardIdx + 1}"]`);
      if (next) {
        next.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setTimeout(() => speakSwipeCardIndex(cardIdx + 1), 420);
      } else {
        stopTts();
      }
    };
    window.speechSynthesis.speak(u);
    return;
  }

  let sIdx = 0;
  window.speechSynthesis.cancel();

  const speakNextSent = () => {
    if (!swipeTtsPlaying) return;
    sentEls.forEach((s, i) => s.classList.toggle('tts-active-sent', i === sIdx));
    if (sIdx >= sentEls.length) {
      const next = track?.querySelector(`.swipe-slide[data-idx="${cardIdx + 1}"]`);
      if (next) {
        next.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setTimeout(() => speakSwipeCardIndex(cardIdx + 1), 420);
      } else {
        stopTts();
      }
      return;
    }
    const elSent = sentEls[sIdx];
    elSent.classList.remove('is-hidden-phrase');
    elSent.classList.add('is-current-phrase');
    const txt = (elSent.innerText || '').trim();
    if (!txt) { sIdx++; speakNextSent(); return; }
    const u = new SpeechSynthesisUtterance(txt);
    u.rate = prefs.ttsRate ?? 1.0;
    u.lang = /[а-яА-ЯёЁ]/.test(txt.slice(0, 120)) ? 'ru-RU' : 'en-US';
    u.onend = () => {
      sIdx++;
      speakNextSent();
    };
    u.onerror = (ev) => {
      if (ev?.error !== 'canceled' && ev?.error !== 'interrupted') stopTts();
    };
    window.speechSynthesis.speak(u);
  };
  speakNextSent();
}

// 5. Personal "🔥 Мои искры" Feed (Saved Reels from all books)
let swipeSparksMode = false;

async function openSparksFeed() {
  allNotesCache = await getAllNotes();
  const sparks = [];
  for (const note of allNotesCache) {
    const lines = (note.content || '').split('\n');
    for (const raw of lines) {
      const line = raw.trim();
      if (line.startsWith('>')) {
        const clean = line.replace(/^>\s*/, '').trim();
        if (clean.length >= 12) {
          sparks.push({ bookTitle: note.title || 'Заметка', text: clean });
        }
      }
    }
  }
  if (!sparks.length) {
    showToast('Пока нет искр — ставь ❤️ в ленте или 🔥 при выделении текста!');
    return;
  }

  // Shuffle lightly so revisiting feels fresh like a feed
  for (let i = sparks.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [sparks[i], sparks[j]] = [sparks[j], sparks[i]];
  }

  swipeSparksMode = true;
  swipeSlidesData = sparks.map((s) => ({ html: `<p>${escapeHtmlJs(s.text)}</p>`, bookTitle: s.bookTitle, text: s.text }));

  const track = el('swipe-track');
  track.innerHTML = '';
  const frag = document.createDocumentFragment();
  const total = sparks.length;

  sparks.forEach((sp, idx) => {
    const slide = document.createElement('section');
    slide.className = 'swipe-slide is-spark' + (idx === 0 ? ' is-active' : '');
    slide.dataset.idx = String(idx);
    slide.dataset.mood = 'spark';
    slide.innerHTML = `
      <div class="swipe-card-inner">
        <div class="spark-book-pill">📖 ${escapeHtmlJs(sp.bookTitle)}</div>
        <p>${escapeHtmlJs(sp.text)}</p>
        <button class="spark-jump-btn" type="button" data-book="${escapeHtmlJs(sp.bookTitle)}" data-query="${escapeHtmlJs(sp.text.replace(/^[🔥⚡\s]+/, '').slice(0, 48))}">Открыть это место в книге →</button>
      </div>
    `;
    frag.appendChild(slide);
  });
  track.appendChild(frag);

  track.querySelectorAll('.spark-jump-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const bTitle = (btn.dataset.book || '').toLowerCase();
      const q = btn.dataset.query || '';
      const book = allBooksCache.find((b) => (b.metadata?.title || '').toLowerCase() === bTitle);
      closeSwipeFeed();
      if (!book) {
        showToast('Книга не найдена в библиотеке');
        return;
      }
      await openReader(book);
      if (q) {
        openSearchModal();
        const inp = el('book-search-input');
        if (inp) { inp.value = q; runBookSearch(); }
      }
    });
  });

  swipeActiveIndex = 0;
  el('swipe-feed-overlay').classList.remove('hidden');
  el('swipe-feed-overlay').setAttribute('aria-hidden', 'false');
  const amb = el('swipe-ambient-bg');
  if (amb) amb.dataset.mood = 'spark';
  updateSwipeHud(0, total);

  if (swipeObserver) swipeObserver.disconnect();
  swipeObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const idx = Number(entry.target.dataset.idx || 0);
          swipeActiveIndex = idx;
          track.querySelectorAll('.swipe-slide.is-active').forEach((s) => s.classList.remove('is-active'));
          entry.target.classList.add('is-active');
          updateSwipeHud(idx, total);
          haptic(5);
          playTactileSound('step');
        }
      }
    },
    { root: track, threshold: 0.6 }
  );
  track.querySelectorAll('.swipe-slide').forEach((s) => swipeObserver.observe(s));
}

function bindV60Events() {
  el('btn-open-sparks')?.addEventListener('click', openSparksFeed);

  el('btn-swipe-subtitles')?.addEventListener('click', async () => {
    prefs.swipeSubtitles = !prefs.swipeSubtitles;
    await saveSettings(prefs).catch(() => {});
    haptic(6);
    if (!swipeSparksMode && currentBookMeta) {
      const saved = swipeActiveIndex;
      await openSwipeFeed(saved);
    }
    showToast(prefs.swipeSubtitles ? '💬 Режим субтитров включён' : '💬 Режим субтитров выключен');
  });

  // Single tap advances subtitle phrase when swipeSubtitles is active
  el('swipe-track')?.addEventListener('click', (e) => {
    if (!prefs.swipeSubtitles || e.target.closest('button')) return;
    const slide = el('swipe-track')?.querySelector(`.swipe-slide[data-idx="${swipeActiveIndex}"]`);
    if (slide) advanceSwipeSubtitle(slide);
  });
}

bindV60Events();

// ==================== v6.1 CROSS-BROWSER AUDIO UNLOCK ====================
(function bindCrossBrowserAudioUnlock() {
  const unlock = () => {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (audioCtx && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted')) {
        audioCtx.resume().catch(() => {});
      } else if (!audioCtx && (prefs.tactileAudio || (prefs.noiseMode && prefs.noiseMode !== 'off')) && Ctx) {
        audioCtx = new Ctx();
        if (prefs.noiseMode && prefs.noiseMode !== 'off') updateBackgroundNoise();
      }
    } catch (_) {}
  };
  document.addEventListener('pointerdown', unlock, { passive: true, once: true });
  document.addEventListener('keydown', unlock, { passive: true, once: true });
})();


// ==================== v6.2 VISUAL VIEWPORT KEYBOARD ADAPTER ====================
(function bindVisualViewportAdapter() {
  const vv = window.visualViewport;
  if (!vv) return;
  const updateKb = () => {
    const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    document.documentElement.style.setProperty('--kb-offset', `${kb > 80 ? kb : 0}px`);
  };
  vv.addEventListener('resize', updateKb, { passive: true });
  vv.addEventListener('scroll', updateKb, { passive: true });
})();

bootstrap();
