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
  getChaptersRange,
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
  golos: "'GolosLocal', 'PlexSansLocal', -apple-system, sans-serif",
  onest: "'OnestLocal', 'InterLocal', -apple-system, sans-serif",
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
  paper: '#FBFBFD', sepia: '#F6EFE2', parchment: '#EFE6D5', eink: '#FFFFFF', kaleido: '#FFFFFF',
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
  bionicEnabled: false, bionicFixation: 45, bionicSaccade: 1, bionicContrast: 'balanced', bionicSpacing: 'balanced',
  beelineEnabled: false, beelinePalette: 'classic', beelineIntensity: 'balanced',
  sfDim: false, sfLead: false, sfNarrow: false,
  focusRuler: false, rulerHeight: 110, rulerOpacity: 58,
  chunking: false, noiseMode: 'off', noiseVol: 35, rsvpWpm: 300,
  autoTheme: false, accent: 'blue', paperGrain: false,
  customBg: '#FAF7F0', customText: '#24211D', ttsRate: 1.0, wakeLock: false,
  paraGap: 1.05, letterSpacing: 0, spotlight: false, dialogues: false,
  autoScroll: false, autoScrollSpeed: 45,
  sortBy: 'recent', pdfViewMode: 'canvas',
  wordSpacing: 0, anchors: false, antiZoneOut: false, activePreset: 'custom',
  blurReveal: false, tactileAudio: false, swipeAutoPace: false, swipeSubtitles: false,
  perfMode: 'auto',
  einkRefreshEvery: 0, kaleidoDerainbow: false, einkBold: false, einkCoverSleep: false, pdfAutoCrop: false,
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
const LOW_RAM_CACHE_ENTRIES = 2;
const pdfPageTextCache = new Map();

// Hardware & Android APK detection for 1GB RAM / weak-CPU / E-Ink / Kaleido Color e-readers
const IS_ANDROID_APK = Boolean(window.__LUMINA_ANDROID_APK__) || /LuminaAPK/i.test(navigator.userAgent);
const IS_EINK_HW = /\bEInk\b/i.test(navigator.userAgent);
const IS_COLOR_EINK_HW = /\bColorEInk\b/i.test(navigator.userAgent);
const IS_BIGME_B6 = /\bBigmeB6\b/i.test(navigator.userAgent);
let einkPageTurnCounter = 0;

function isEinkActive() {
  const th = getEffectiveTheme();
  return th === 'eink' || th === 'kaleido' || IS_EINK_HW;
}

function triggerEinkFullRefresh() {
  einkPageTurnCounter = 0;
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.triggerEinkFullRefresh === 'function') {
      if (window.AndroidBridge.triggerEinkFullRefresh()) return;
    }
  } catch {}
  // Universal anti-ghosting 120ms black->white flash fallback (like KOReader)
  const flash = el('eink-flash-overlay');
  if (!flash) return;
  flash.style.background = '#000000';
  flash.style.display = 'block';
  setTimeout(() => {
    flash.style.background = '#FFFFFF';
    setTimeout(() => { flash.style.display = 'none'; }, 55);
  }, 65);
}

function noteEinkPageTurn(weight = 1) {
  updateEinkMiniStatus();
  const every = Number(prefs.einkRefreshEvery || 0);
  if (every <= 0) return;
  einkPageTurnCounter += Math.max(1, weight);
  if (einkPageTurnCounter >= every) {
    triggerEinkFullRefresh();
  }
}

let screensaverSyncTimer = null;
let lastScreensaverKey = '';

function computeCurrentBookProgressPct() {
  if (!currentBookMeta) return 0;
  const totalCh = Math.max(1, currentBookToc?.chaptersMeta?.length || currentBookMeta.totalChapters || 1);
  const ratio = Math.max(0, Math.min(1, Number(currentBookMeta.lastScrollRatio || 0)));
  return Math.max(0, Math.min(100, Math.round(((currentChapterIdx + ratio) / totalCh) * 100)));
}

function updateEinkMiniStatus() {
  const leftEl = el('eink-status-left');
  const rightEl = el('eink-status-right');
  if (!leftEl || !rightEl || !currentBookMeta || !isEinkActive()) return;
  const totalCh = Math.max(1, currentBookToc?.chaptersMeta?.length || currentBookMeta.totalChapters || 1);
  const pct = computeCurrentBookProgressPct();
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  let bat = '';
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.getBatteryLevel === 'function') {
      const lvl = window.AndroidBridge.getBatteryLevel();
      if (lvl >= 0) bat = ` · 🔋${lvl}%`;
    }
  } catch {}
  leftEl.textContent = `Гл. ${currentChapterIdx + 1}/${totalCh} · ${pct}%`;
  rightEl.textContent = `${hh}:${mm}${bat}`;
}

function scheduleScreensaverCoverSync(delayMs = 3500) {
  if (!prefs.einkCoverSleep || !currentBookMeta) return;
  if (!window.AndroidBridge || typeof window.AndroidBridge.updateScreensaverCover !== 'function') return;
  const pct = computeCurrentBookProgressPct();
  const key = `${currentBookMeta.id}:${pct}:${getEffectiveTheme()}`;
  if (key === lastScreensaverKey) return;
  clearTimeout(screensaverSyncTimer);
  screensaverSyncTimer = setTimeout(() => {
    syncScreensaverCoverNow(false);
  }, delayMs);
}

async function syncScreensaverCoverNow(manual = false) {
  if (!currentBookMeta) {
    if (manual) showToast('Откройте книгу, чтобы обновить обложку экрана сна');
    return;
  }
  const hasBridge = Boolean(window.AndroidBridge && typeof window.AndroidBridge.updateScreensaverCover === 'function');
  if (!hasBridge && !manual) return;

  const pct = computeCurrentBookProgressPct();
  const theme = getEffectiveTheme();
  const isMono = theme === 'eink';
  const totalCh = Math.max(1, currentBookToc?.chaptersMeta?.length || currentBookMeta.totalChapters || 1);

  // Native Bigme B6 6" 300 PPI portrait ratio (1072x1448) with "Bar below cover" layout
  const W = 1072;
  const H = 1448;
  const BAR_H = 136;
  const COVER_H = H - BAR_H;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, W, H);

  const coverUrl = currentBookMeta.metadata?.cover_data_url || currentBookMeta.cover_data_url || currentBookMeta.coverDataUrl || '';
  let drewCover = false;
  if (coverUrl) {
    try {
      const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = reject;
        im.src = coverUrl;
      });
      const pad = 28;
      const maxW = W - pad * 2;
      const maxH = COVER_H - pad * 2;
      const scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight);
      const dw = Math.round(img.naturalWidth * scale);
      const dh = Math.round(img.naturalHeight * scale);
      const dx = Math.round((W - dw) / 2);
      const dy = Math.round((COVER_H - dh) / 2);
      ctx.save();
      if (isMono) {
        ctx.filter = 'grayscale(100%) contrast(1.18)';
      } else if (theme === 'kaleido') {
        ctx.filter = 'brightness(1.05) contrast(1.14) saturate(1.38)';
      }
      ctx.drawImage(img, dx, dy, dw, dh);
      ctx.restore();
      ctx.strokeStyle = '#222222';
      ctx.lineWidth = 2;
      ctx.strokeRect(dx, dy, dw, dh);
      drewCover = true;
    } catch {}
  }

  if (!drewCover) {
    // Clean minimalist typographic cover for books without embedded cover art
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 4;
    ctx.strokeRect(56, 64, W - 112, COVER_H - 128);
    ctx.fillStyle = '#000000';
    ctx.textAlign = 'center';
    ctx.font = '700 54px serif';
    const title = String(currentBookMeta.metadata?.title || currentBookMeta.title || 'Lumina Reader');
    const words = title.split(/\s+/);
    const lines = [];
    let cur = '';
    for (const w of words) {
      const test = cur ? cur + ' ' + w : w;
      if (ctx.measureText(test).width > W - 200 && cur) {
        lines.push(cur);
        cur = w;
        if (lines.length >= 5) break;
      } else cur = test;
    }
    if (cur && lines.length < 6) lines.push(cur);
    let y = Math.round(COVER_H * 0.42) - (lines.length * 32);
    for (const ln of lines) {
      ctx.fillText(ln, W / 2, y);
      y += 68;
    }
    const authorName = currentBookMeta.metadata?.author || currentBookMeta.author || '';
    if (authorName) {
      ctx.font = '500 34px sans-serif';
      ctx.fillStyle = '#333333';
      ctx.fillText(String(authorName).slice(0, 44), W / 2, y + 48);
    }
  }

  // Bottom progress bar strip ("Bar below cover" for Bigme B6 6" screen)
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, COVER_H, W, BAR_H);
  ctx.fillStyle = '#000000';
  ctx.fillRect(40, COVER_H, W - 80, 3);

  ctx.textAlign = 'left';
  ctx.fillStyle = '#000000';
  ctx.font = '700 30px sans-serif';
  const shortTitle = String(currentBookMeta.metadata?.title || currentBookMeta.title || '').slice(0, 34);
  ctx.fillText(shortTitle, 44, COVER_H + 52);

  ctx.textAlign = 'right';
  ctx.font = '700 30px sans-serif';
  ctx.fillText(`${pct}% · ${currentChapterIdx + 1}/${totalCh}`, W - 44, COVER_H + 52);

  // Progress bar track + fill
  const barX = 44;
  const barY = COVER_H + 78;
  const barW = W - 88;
  const barH = 22;
  ctx.fillStyle = '#E6E6E6';
  ctx.fillRect(barX, barY, barW, barH);
  ctx.fillStyle = isMono ? '#000000' : '#0044CC';
  ctx.fillRect(barX, barY, Math.round((barW * pct) / 100), barH);
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 2;
  ctx.strokeRect(barX, barY, barW, barH);

  const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
  // Immediately release 6MB canvas backing buffer on 1-2GB RAM devices
  canvas.width = 0;
  canvas.height = 0;

  const b64 = dataUrl.split(',')[1] || '';
  if (hasBridge && b64) {
    lastScreensaverKey = `${currentBookMeta.id}:${pct}:${theme}`;
    window.AndroidBridge.updateScreensaverCover(b64, manual);
  } else if (manual) {
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = 'lumina_cover.jpg';
    a.click();
    showToast('Обложка lumina_cover.jpg сохранена');
  }
}

// Yellowed-paper-aware RGB chroma detector (inspired by derainbowify color_detect.c)
// Ignores warm/cream B&W paper tints (min>210 & chroma<36) so yellowed B&W scans are not misclassified as color art.
function detectImageDataIsColored(data, width, height, chromaThreshold = 26) {
  if (!data || !width || !height) return false;
  const stepX = Math.max(1, Math.floor(width / 48));
  const stepY = Math.max(1, Math.floor(height / 48));
  let sampled = 0;
  let coloredHits = 0;
  for (let y = 0; y < height; y += stepY) {
    const rowBase = y * width * 4;
    for (let x = 0; x < width; x += stepX) {
      const off = rowBase + x * 4;
      const r = data[off], g = data[off + 1], b = data[off + 2];
      sampled++;
      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const chroma = maxC - minC;
      if (chroma <= chromaThreshold) continue;
      // Skip faint cream/yellowed scan paper background (high brightness + mild warm cast)
      if (minC > 210 && chroma < 38) continue;
      coloredHits++;
    }
  }
  const minHits = Math.max(6, Math.floor(sampled * 0.004));
  return coloredHits >= minHits;
}

const DERAINBOW_LUT = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    t[i] = i >= 228 ? 255 : (i <= 42 ? 0 : (((i - 42) * 255) / 186) | 0);
  }
  return t;
})();

function applyKaleidoFilterToCanvas(canvas) {
  if (!canvas) return;
  canvas.classList.remove('kaleido-bw-derainbow', 'kaleido-color-boost');
  const theme = getEffectiveTheme();
  const wantKaleido = Boolean(prefs.kaleidoDerainbow || theme === 'kaleido');
  if (!wantKaleido && theme !== 'eink') return;
  try {
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    // Single GPU->CPU readback for both color detection and in-place pixel processing (zero extra GPU filter layer)
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const colored = detectImageDataIsColored(d, w, h, 26);
    if (!colored) {
      // L1-cache 256-byte LUT: zero division & zero branches per pixel (~3x faster on ARM Cortex-A53)
      const lut = DERAINBOW_LUT;
      for (let i = 0, len = d.length; i < len; i += 4) {
        const out = lut[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8];
        d[i] = out;
        d[i + 1] = out;
        d[i + 2] = out;
      }
      ctx.putImageData(img, 0, 0);
    } else if (wantKaleido) {
      // In-place Kaleido 3 CFA color boost: lifts dark CFA shadow crush, boosts saturation 1.38x, snaps white margins to pure #FFFFFF
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
        const luma = (r * 77 + g * 150 + b * 29) >> 8;
        if (minC >= 234 && (maxC - minC) < 18) {
          d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
          continue;
        }
        const lifted = luma < 245 ? Math.min(255, luma + 8) : luma;
        let nr = lifted + (((r - luma) * 353) >> 8);
        let ng = lifted + (((g - luma) * 353) >> 8);
        let nb = lifted + (((b - luma) * 353) >> 8);
        d[i] = nr < 0 ? 0 : (nr > 255 ? 255 : nr);
        d[i + 1] = ng < 0 ? 0 : (ng > 255 ? 255 : ng);
        d[i + 2] = nb < 0 ? 0 : (nb > 255 ? 255 : nb);
      }
      ctx.putImageData(img, 0, 0);
      // Colored Kaleido CFA pages accumulate ghosting ~2x faster than monochrome text
      noteEinkPageTurn(1);
    }
  } catch {
    if (wantKaleido) canvas.classList.add('kaleido-bw-derainbow');
  }
}

let kaleidoProbeCanvas = null;
function applyKaleidoFilterToImage(img) {
  if (!img) return;
  img.classList.remove('kaleido-bw-derainbow', 'kaleido-color-boost');
  if (!prefs.kaleidoDerainbow && getEffectiveTheme() !== 'kaleido') return;
  const run = () => {
    try {
      if (!kaleidoProbeCanvas) {
        kaleidoProbeCanvas = document.createElement('canvas');
        kaleidoProbeCanvas.width = 64;
        kaleidoProbeCanvas.height = 64;
      }
      const pctx = kaleidoProbeCanvas.getContext('2d', { willReadFrequently: true });
      pctx.clearRect(0, 0, 64, 64);
      pctx.drawImage(img, 0, 0, 64, 64);
      const imgData = pctx.getImageData(0, 0, 64, 64);
      const colored = detectImageDataIsColored(imgData.data, 64, 64, 24);
      img.classList.add(colored ? 'kaleido-color-boost' : 'kaleido-bw-derainbow');
    } catch {
      img.classList.add('kaleido-bw-derainbow');
    }
  };
  if (img.complete && img.naturalWidth > 0) run();
  else img.addEventListener('load', run, { once: true });
}
const DETECTED_LOW_END_HW = Boolean(
  window.__LUMINA_LOW_RAM__ ||
  /LowRAM/i.test(navigator.userAgent) ||
  (typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 2) ||
  (typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency <= 4 && /Android/i.test(navigator.userAgent))
);

function isLowPowerMode() {
  if (prefs.perfMode === 'lite') return true;
  if (prefs.perfMode === 'full') return false;
  return Boolean(
    DETECTED_LOW_END_HW ||
    getEffectiveTheme() === 'eink' ||
    getEffectiveTheme() === 'kaleido' ||
    IS_EINK_HW ||
    (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  );
}

function getCacheLimit() {
  return isLowPowerMode() ? LOW_RAM_CACHE_ENTRIES : MAX_CACHE_ENTRIES;
}

function pruneMemoryCaches(keepCurrent = true) {
  const keepIdx = keepCurrent && currentBookMeta ? currentChapterIdx : -1;
  for (const key of Array.from(rawChapterCache.keys())) {
    if (key !== keepIdx) rawChapterCache.delete(key);
  }
  for (const key of Array.from(bionicCache.keys())) {
    if (!keepCurrent || !String(key).startsWith(`${keepIdx}:`)) bionicCache.delete(key);
  }
  const keepPdfKey = keepCurrent && currentBookMeta ? `${currentBookMeta.id}:${currentChapterIdx + 1}` : '';
  for (const key of Array.from(pdfPageTextCache.keys())) {
    if (key !== keepPdfKey) pdfPageTextCache.delete(key);
  }
  if (kaleidoProbeCanvas) {
    kaleidoProbeCanvas.width = 0;
    kaleidoProbeCanvas.height = 0;
    kaleidoProbeCanvas = null;
  }
  if (!keepCurrent) reachedMilestones.clear();
}

// Native Android APK hooks (onTrimMemory, Back button, Volume/Page keys)
async function maybeRecyclePrimaryWorker(thresholdBytes = 24 * 1024 * 1024) {
  if (!primaryWorker || !wasmReady || !isLowPowerMode()) return;
  try {
    const mem = await callWorker('memstats');
    if (typeof mem === 'number' && mem > thresholdBytes) {
      terminateWorkerSafe(primaryWorker);
      primaryWorker = spawnWasmWorker();
      await callWorker('init');
      searchCachedBookId = null;
    }
  } catch {}
}

window.__luminaLowMemory = () => {
  pruneMemoryCaches(true);
  if (wasmReady) callWorker('clear_search_book').catch(() => {});
  searchCachedBookId = null;
  maybeRecyclePrimaryWorker(16 * 1024 * 1024);
};

window.__luminaHandleBack = () => {
  const openModal = document.querySelector('.modal:not(.hidden), .rsvp-modal:not(.hidden), .swipe-feed:not(.hidden)');
  if (openModal) {
    if (openModal.id === 'rsvp-modal') closeRsvpModal();
    else if (openModal.id === 'swipe-feed-modal') closeSwipeFeed();
    else if (openModal.id === 'search-modal') closeSearchModal();
    else openModal.classList.add('hidden');
    return true;
  }
  const openDrawer = document.querySelector('.toc-drawer.open, .settings-sheet.open, .notes-drawer.open, .bookmarks-drawer.open');
  if (openDrawer) {
    closeOverlays();
    return true;
  }
  if (currentBookMeta && el('reader-view')?.classList.contains('active')) {
    closeReader();
    return true;
  }
  return false;
};

window.__luminaHardwareKey = (dir) => {
  if (!currentBookMeta || !el('reader-view')?.classList.contains('active')) return false;
  const scrollEl = el('reader-scroll');
  if (!scrollEl) return false;
  if (isPdfCanvasActive()) {
    if (dir === 'next' && currentChapterIdx < (currentBookToc?.chaptersMeta?.length || 1) - 1) {
      goToChapter(currentChapterIdx + 1);
    } else if (dir === 'prev' && currentChapterIdx > 0) {
      goToChapter(currentChapterIdx - 1);
    }
    return true;
  }
  const step = Math.max(120, Math.round(scrollEl.clientHeight * 0.88));
  if (dir === 'next') {
    if (scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 24) {
      if (currentChapterIdx < (currentBookToc?.chaptersMeta?.length || 1) - 1) goToChapter(currentChapterIdx + 1);
    } else {
      scrollEl.scrollTop += step;
      noteEinkPageTurn();
    }
  } else {
    if (scrollEl.scrollTop <= 24) {
      if (currentChapterIdx > 0) goToChapter(currentChapterIdx - 1);
    } else {
      scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop - step);
      noteEinkPageTurn();
    }
  }
  return true;
};

function syncAndroidReaderState() {
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.setReaderState === 'function') {
      const inReader = Boolean(currentBookMeta && el('reader-view')?.classList.contains('active'));
      window.AndroidBridge.setReaderState(inReader, Boolean(ttsSpeaking));
    }
  } catch {}
}

window.__luminaOpenIncomingBook = async (token, filename) => {
  if (!token) return;
  try {
    const resp = await fetch(`https://appassets.androidplatform.net/__incoming__/${encodeURIComponent(token)}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const buf = await resp.arrayBuffer();
    const safeName = (filename && String(filename).trim()) || 'book.epub';
    const file = new File([buf], safeName, { type: 'application/octet-stream', lastModified: Date.now() });
    await importFilesBatch([file], true);
  } catch (err) {
    console.error('Incoming Android book open failed:', err);
    showToast('Не удалось открыть файл книги');
  }
};

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (isLowPowerMode()) pruneMemoryCaches(true);
    try {
      if (typeof audioCtx !== 'undefined' && audioCtx && audioCtx.state === 'running' && prefs.noiseMode === 'off') {
        audioCtx.suspend().catch(() => {});
      }
    } catch {}
  }
});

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
      if (payload.typographer !== false && directWasm.typographer_ru_html) html = directWasm.typographer_ru_html(html);
      if (payload.chunking) html = directWasm.chunk_paragraphs_html(html, payload.maxSentences || 2);
      if (payload.dialogues) html = directWasm.highlight_dialogues_html(html);
      if (payload.anchors) html = directWasm.highlight_anchors_html(html);
      if (payload.sfDim || payload.sfLead) html = directWasm.smart_focus_html(html, Boolean(payload.sfDim), Boolean(payload.sfLead));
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
    case 'search_batch': {
      return directWasm.search_chapters_batch_json(
        payload.chaptersJson || '[]',
        payload.startIndex || 0,
        payload.query || '',
        payload.maxHits || 80
      );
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
        const lite = isLowPowerMode();
        const maxW = lite ? 220 : 300;
        const maxH = lite ? 330 : 450;
        const quality = lite ? 0.72 : 0.78;
        const scale = Math.min(1, maxW / img.width, maxH / img.height);
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const webp = canvas.toDataURL('image/webp', quality);
        const out = webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', quality);
        canvas.width = 0;
        canvas.height = 0;
        resolve(out);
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
  setupPwaInstallPrompt();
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
        new Promise((_, rej) => setTimeout(() => rej(new Error('Worker timeout')), 8000)),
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
  // Открыть книгу, переданную через Android ACTION_VIEW при холодном запуске APK
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.consumePendingBook === 'function') {
      const raw = window.AndroidBridge.consumePendingBook();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.token) {
          window.__luminaOpenIncomingBook(parsed.token, parsed.filename);
        }
      }
    }
  } catch {}
  initPwaLaunchAndShortcuts();
  // Автопроверка: удалить книги, чьи исходные файлы/папки уже удалены с диска
  reconcileMissingSourceBooks({ requestPermission: false, silent: true }).catch(() => {});
}

function registerServiceWorker() {
  if (IS_ANDROID_APK) return;
  if ('serviceWorker' in navigator) {
    let swReloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!swReloading) {
        swReloading = true;
        showToast('Установлено обновление — перезагрузите страницу для применения');
      }
    });
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      if (reg.waiting && navigator.serviceWorker.controller) {
        reg.waiting.postMessage({ type: 'SKIP_WAITING' });
      }
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) {
            nw.postMessage({ type: 'SKIP_WAITING' });
          }
        });
      });
      // Silently check for SW updates when returning to a long-lived PWA tab (at most once per hour)
      let lastSwCheck = Date.now();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && navigator.onLine && Date.now() - lastSwCheck > 3600000) {
          lastSwCheck = Date.now();
          reg.update().catch(() => {});
        }
      });
    }).catch((e) => console.warn('SW:', e));
  }
}

let deferredPwaInstallPrompt = null;

function setupPwaInstallPrompt() {
  if (IS_ANDROID_APK) return;
  const installBtn = el('btn-install-pwa');
  if (!installBtn) return;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPwaInstallPrompt = e;
    installBtn.classList.remove('hidden');
  });

  installBtn.addEventListener('click', async () => {
    if (!deferredPwaInstallPrompt) return;
    const promptEvt = deferredPwaInstallPrompt;
    deferredPwaInstallPrompt = null;
    try {
      promptEvt.prompt();
      const choice = await promptEvt.userChoice;
      if (choice?.outcome === 'accepted') {
        installBtn.classList.add('hidden');
      }
    } catch {}
  });

  window.addEventListener('appinstalled', () => {
    deferredPwaInstallPrompt = null;
    installBtn.classList.add('hidden');
    showToast('Lumina установлена как приложение');
  });
}

function initPwaLaunchAndShortcuts() {
  if (IS_ANDROID_APK) return;

  // PWA File Handling API: "Open With -> Lumina Reader" from OS file manager
  if ('launchQueue' in window && typeof window.launchQueue?.setConsumer === 'function') {
    window.launchQueue.setConsumer(async (launchParams) => {
      const handles = launchParams?.files;
      if (!handles || !handles.length) return;
      const files = [];
      for (const h of handles) {
        try {
          if (typeof h.getFile === 'function') {
            files.push(await h.getFile());
          }
        } catch {}
      }
      if (files.length) {
        importFilesBatch(files, true).catch(() => {});
      }
    });
  }

  // PWA App Shortcuts (?action=continue | ?action=sparks)
  try {
    const params = new URLSearchParams(window.location.search);
    const action = params.get('action');
    if (action) {
      history.replaceState(null, '', window.location.pathname + window.location.hash);
      if (action === 'sparks') {
        openSparksFeed().catch(() => {});
      } else if (action === 'continue' && Array.isArray(allBooksCache) && allBooksCache.length) {
        const latest = [...allBooksCache].sort((a, b) => (b.lastOpened || b.addedAt || 0) - (a.lastOpened || a.addedAt || 0))[0];
        if (latest) openReader(latest).catch(() => {});
      }
    }
  } catch {}
}

function updateOnlineStatus() {
  const pill = el('offline-pill');
  if (pill) pill.textContent = navigator.onLine ? 'Офлайн готов' : 'Офлайн-режим';
}

async function initPrefs() {
  const saved = await loadSettings().catch(() => null);
  if (saved) {
    prefs = { ...DEFAULT_PREFS, ...saved };
  } else {
    if (window.innerWidth <= 420) {
      prefs.fontSize = 17;
      prefs.lineHeight = 1.65;
    }
    if (IS_COLOR_EINK_HW) {
      prefs.theme = 'kaleido';
      prefs.kaleidoDerainbow = true;
      prefs.einkRefreshEvery = IS_BIGME_B6 ? 6 : 10;
      prefs.einkBold = true;
    } else if (IS_EINK_HW) {
      prefs.theme = 'eink';
      prefs.einkRefreshEvery = 10;
      prefs.einkBold = true;
    }
    if (IS_BIGME_B6) {
      // 6-inch 300 PPI Bigme B6 (Color / B&W) + 2100mAh battery optimal defaults
      prefs.fontSize = 18;
      prefs.lineHeight = 1.58;
      prefs.wakeLock = false;
      prefs.einkCoverSleep = true;
      prefs.pdfAutoCrop = true;
    }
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
  const liteActive = isLowPowerMode();
  document.documentElement.dataset.perf = liteActive ? 'lite' : 'full';
  document.querySelectorAll('#perf-mode-group button').forEach((b) =>
    b.classList.toggle('active', b.dataset.perf === (prefs.perfMode || 'auto'))
  );
  const perfHint = el('perf-mode-hint');
  if (perfHint) {
    perfHint.textContent = liteActive
      ? 'Активен эконом-режим: без размытия и лишних анимаций, малый кэш ОЗУ (все функции работают)'
      : 'Максимальный режим: все визуальные эффекты и расширенный кэш глав';
  }
  if (liteActive) pruneMemoryCaches(true);
  document.documentElement.dataset.einkBold = prefs.einkBold ? '1' : '0';
  if (el('toggle-kaleido-derainbow')) el('toggle-kaleido-derainbow').checked = Boolean(prefs.kaleidoDerainbow);
  if (el('toggle-eink-cover-sleep')) el('toggle-eink-cover-sleep').checked = Boolean(prefs.einkCoverSleep);
  if (el('toggle-pdf-autocrop')) el('toggle-pdf-autocrop').checked = Boolean(prefs.pdfAutoCrop);
  if (el('toggle-eink-bold')) el('toggle-eink-bold').checked = Boolean(prefs.einkBold);
  document.querySelectorAll('#eink-refresh-group button').forEach((b) =>
    b.classList.toggle('active', Number(b.dataset.refresh) === Number(prefs.einkRefreshEvery || 0))
  );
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
  const resolvedThemeHex = effTheme === 'custom' ? (prefs.customBg || '#FAF7F0') : (THEME_META_COLORS[effTheme] || '#FBFBFD');
  const metaTheme = el('meta-theme-color');
  if (metaTheme) metaTheme.setAttribute('content', resolvedThemeHex);
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.setSystemBars === 'function') {
      window.AndroidBridge.setSystemBars(resolvedThemeHex, isEffectiveDarkMode());
    }
  } catch {}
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
  if (el('toggle-sf-dim')) el('toggle-sf-dim').checked = Boolean(prefs.sfDim);
  if (el('toggle-sf-lead')) el('toggle-sf-lead').checked = Boolean(prefs.sfLead);
  if (el('toggle-sf-narrow')) el('toggle-sf-narrow').checked = Boolean(prefs.sfNarrow);
  if (el('toggle-anti-zoneout')) el('toggle-anti-zoneout').checked = Boolean(prefs.antiZoneOut);
  el('btn-quick-focus')?.classList.toggle('active', prefs.activePreset === 'trance' || prefs.activePreset === 'quiet' || prefs.activePreset === 'deep' || prefs.activePreset === 'flow');
  const presetLabels = { trance: 'Магнитный транс', quiet: 'Тихий фокус', deep: 'Сложный текст', flow: 'Турбо-поток', night: 'Антистресс', classic: 'Классика', custom: 'Свой' };
  if (el('toggle-blur-reveal')) el('toggle-blur-reveal').checked = Boolean(prefs.blurReveal);
  if (el('toggle-tactile-audio')) el('toggle-tactile-audio').checked = Boolean(prefs.tactileAudio);
  el('cinema-vignette')?.classList.toggle('hidden', !(currentBookMeta && (prefs.activePreset === 'trance' || prefs.blurReveal)));
  if (el('active-preset-badge')) el('active-preset-badge').textContent = presetLabels[prefs.activePreset || 'custom'] || 'Свой';
  document.querySelectorAll('#adhd-preset-group button').forEach((b) =>
    b.classList.toggle('active', b.dataset.preset === prefs.activePreset)
  );

  const dimAlpha = Math.max(0, Math.min(0.6, (100 - (prefs.brightness ?? 100)) / 100));
  const warmAlpha = Math.max(0, Math.min(0.45, ((prefs.warmth ?? 0) / 100) * 0.7));
  const dimEl = el('dim-overlay');
  const warmEl = el('warm-overlay');
  if (dimEl) {
    dimEl.style.display = dimAlpha > 0.001 ? 'block' : 'none';
    dimEl.style.opacity = String(dimAlpha);
  }
  if (warmEl) {
    warmEl.style.display = warmAlpha > 0.001 ? 'block' : 'none';
    warmEl.style.opacity = String(warmAlpha);
  }

  el('range-brightness').value = prefs.brightness ?? 100;
  el('val-brightness').textContent = `${prefs.brightness ?? 100}%`;
  el('range-warmth').value = prefs.warmth ?? 0;
  el('val-warmth').textContent = `${prefs.warmth ?? 0}%`;
  el('toggle-tapzones').checked = prefs.tapZones !== false;

  const contentEl = el('reader-content');
  if (contentEl) {
    contentEl.classList.toggle('two-columns', Number(prefs.columns) === 2 && window.innerWidth > 680);
    contentEl.classList.toggle('beeline-active', Boolean(prefs.beelineEnabled));
    contentEl.classList.toggle('bionic-active', Boolean(prefs.bionicEnabled));
    contentEl.classList.toggle('sf-narrow', Boolean(prefs.sfNarrow));
    contentEl.classList.toggle('sf-active', Boolean(prefs.sfDim || prefs.sfLead || prefs.sfNarrow));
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

  const BIONIC_TAIL_OPACITY = { soft: '0.78', balanced: '0.62', high: '0.46' };
  const BIONIC_WORD_GAP = { tight: 0, balanced: 0.09, airy: 0.18 };
  const BIONIC_LETTER_GAP = { tight: 0, balanced: 0.25, airy: 0.6 };
  const bContrast = prefs.bionicContrast || 'balanced';
  const bSpacing = prefs.bionicSpacing || 'balanced';
  rootStyle.setProperty('--bionic-tail-opacity', BIONIC_TAIL_OPACITY[bContrast] || '0.62');
  const effBionicWs = Math.max(customWs, BIONIC_WORD_GAP[bSpacing] ?? 0.09);
  const effBionicLs = Math.max(customLs, BIONIC_LETTER_GAP[bSpacing] ?? 0.25);
  rootStyle.setProperty('--bionic-effective-ws', effBionicWs > 0 ? `${effBionicWs.toFixed(2)}em` : 'normal');
  rootStyle.setProperty('--bionic-effective-ls', effBionicLs > 0 ? `${effBionicLs.toFixed(2)}px` : 'normal');
  document.querySelectorAll('#bionic-contrast-group button').forEach((b) =>
    b.classList.toggle('active', b.dataset.contrast === bContrast)
  );
  document.querySelectorAll('#bionic-spacing-group button').forEach((b) =>
    b.classList.toggle('active', b.dataset.spacing === bSpacing)
  );
  document.querySelectorAll('.swipe-card-inner').forEach((card) =>
    card.classList.toggle('bionic-active', Boolean(prefs.bionicEnabled))
  );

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
  document.querySelectorAll('#beeline-intensity-group button').forEach((b) =>
    b.classList.toggle('active', b.dataset.intensity === (prefs.beelineIntensity || 'balanced'))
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
  const rv = el('reader-view');
  const next = Boolean(hidden);
  if (rv.classList.contains('chrome-hidden') === next) return;
  rv.classList.toggle('chrome-hidden', next);
  if (next) updateEinkMiniStatus();
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.setImmersiveMode === 'function') {
      window.AndroidBridge.setImmersiveMode(Boolean(next && isEinkActive()));
    }
  } catch {}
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

  dropZone.addEventListener('click', () => pickAndImportFiles());
  dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('drag-over'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    const entries = await extractDroppedFiles(e.dataTransfer);
    if (entries.length) importFilesBatch(entries, entries.length === 1);
  });

  // При возврате во вкладку/окно проверяем, не удалены ли файлы книг на носителе
  let lastReconcileAt = 0;
  const triggerAutoReconcile = () => {
    const now = Date.now();
    if (now - lastReconcileAt < 3000) return;
    lastReconcileAt = now;
    reconcileMissingSourceBooks({ requestPermission: false, silent: true }).catch(() => {});
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') triggerAutoReconcile();
  });
  window.addEventListener('focus', triggerAutoReconcile);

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
    rawChapterCache.clear();
    bionicCache.clear();
    if (wasmReady) callWorker('clear_search_book').catch(() => {});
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
    const a = Math.max(0, Math.min(0.6, (100 - prefs.brightness) / 100));
    const d = el('dim-overlay');
    if (d) { d.style.display = a > 0.001 ? 'block' : 'none'; d.style.opacity = String(a); }
    schedulePrefsSave();
  });
  el('range-warmth').addEventListener('input', (e) => {
    prefs.warmth = Number(e.target.value);
    el('val-warmth').textContent = `${prefs.warmth}%`;
    const a = Math.max(0, Math.min(0.45, (prefs.warmth / 100) * 0.7));
    const w = el('warm-overlay');
    if (w) { w.style.display = a > 0.001 ? 'block' : 'none'; w.style.opacity = String(a); }
    schedulePrefsSave();
  });
  el('toggle-tapzones').addEventListener('change', (e) => {
    prefs.tapZones = e.target.checked;
    if (!prefs.tapZones) setChromeHidden(false);
    persistPrefs(false, false);
  });

  document.querySelectorAll('.theme-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      prefs.theme = btn.dataset.theme;
      persistPrefs(false, true);
      el('reader-content')?.querySelectorAll('img').forEach((img) => applyKaleidoFilterToImage(img));
      if (isPdfCanvasActive() && currentPdfDoc) {
        renderPdfPageCanvas(currentChapterIdx + 1).catch(() => {});
      }
    });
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
  document.querySelectorAll('#bionic-contrast-group button').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.bionicContrast = btn.dataset.contrast; persistPrefs(false, false); });
  });
  document.querySelectorAll('#bionic-spacing-group button').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.bionicSpacing = btn.dataset.spacing; persistPrefs(false, true); });
  });

  el('toggle-beeline').addEventListener('change', (e) => { prefs.beelineEnabled = e.target.checked; persistPrefs(true); });
  el('toggle-sf-dim')?.addEventListener('change', (e) => { prefs.sfDim = e.target.checked; persistPrefs(true); });
  el('toggle-sf-lead')?.addEventListener('change', (e) => { prefs.sfLead = e.target.checked; persistPrefs(true); });
  el('toggle-sf-narrow')?.addEventListener('change', (e) => { prefs.sfNarrow = e.target.checked; persistPrefs(false, true); });
  document.querySelectorAll('#beeline-palette-group button').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.beelinePalette = btn.dataset.palette; persistPrefs(false, true); });
  });
  document.querySelectorAll('#beeline-intensity-group button').forEach((btn) => {
    btn.addEventListener('click', () => { prefs.beelineIntensity = btn.dataset.intensity; persistPrefs(false, true); });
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
      if (Math.abs(ratio - (scrollEl._lastRatio ?? -1)) >= 0.002) {
        scrollEl._lastRatio = ratio;
        updateMicroProgress(ratio);
        checkAntiZoneOutMilestone(ratio);
      }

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
        scheduleScreensaverCoverSync(3500);
      }, (IS_BIGME_B6 || isEinkActive()) ? 850 : 420);
    });
  }, { passive: true });

  scrollEl.addEventListener('click', (e) => {
    if (!currentBookMeta || prefs.tapZones === false) return;
    if (e.target.closest('a, button, input')) return;
    if (window.getSelection && window.getSelection().toString().length > 0) return;
    // Guard bottom 14px against accidental palm/thumb graze on Bigme B6 virtual capacitive buttons
    if ((IS_BIGME_B6 || isEinkActive()) && e.clientY > window.innerHeight - 14) return;

    const x = e.clientX / window.innerWidth;
    const compactEink = IS_BIGME_B6 || (isEinkActive() && window.innerWidth <= 640);
    const leftEdge = compactEink ? 0.28 : 0.22;
    const rightEdge = compactEink ? 0.68 : 0.78;
    const stepRatio = compactEink ? 0.88 : 0.84;

    if (x < leftEdge) {
      if (scrollEl.scrollTop <= 8) { haptic(8); goToChapter(currentChapterIdx - 1); }
      else {
        scrollEl.scrollBy({ top: -Math.round(scrollEl.clientHeight * stepRatio), behavior: isEinkActive() ? 'auto' : 'smooth' });
        noteEinkPageTurn();
      }
    } else if (x > rightEdge) {
      const atBottom = scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 16;
      if (atBottom) { haptic(8); goToChapter(currentChapterIdx + 1); }
      else {
        scrollEl.scrollBy({ top: Math.round(scrollEl.clientHeight * stepRatio), behavior: isEinkActive() ? 'auto' : 'smooth' });
        noteEinkPageTurn();
      }
    } else {
      setChromeHidden(!el('reader-view').classList.contains('chrome-hidden'));
    }
  });

  let touchStartX = 0;
  let touchStartY = 0;
  let twoFingerTapStart = 0;
  scrollEl.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2 && isEinkActive()) {
      twoFingerTapStart = Date.now();
      return;
    }
    twoFingerTapStart = 0;
    if (e.touches.length === 1) {
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    }
  }, { passive: true });
  scrollEl.addEventListener('touchend', (e) => {
    if (twoFingerTapStart && e.touches.length === 0) {
      const dt = Date.now() - twoFingerTapStart;
      twoFingerTapStart = 0;
      if (dt < 320 && isEinkActive()) {
        triggerEinkFullRefresh();
        return;
      }
    }
    if (!currentBookMeta || e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = e.changedTouches[0].clientY - touchStartY;
    if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.6) {
      haptic(10);
      if (isEinkActive()) {
        window.__luminaHardwareKey(dx < 0 ? 'next' : 'prev');
      } else {
        if (dx < 0) goToChapter(currentChapterIdx + 1);
        else goToChapter(currentChapterIdx - 1);
      }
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
    if (e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey && isEinkActive())) {
      e.preventDefault();
      window.__luminaHardwareKey('next');
      return;
    }
    if (e.key === 'PageUp' || (e.key === ' ' && e.shiftKey && isEinkActive())) {
      e.preventDefault();
      window.__luminaHardwareKey('prev');
      return;
    }
    if (e.key === 'ArrowRight') {
      if (isEinkActive()) { e.preventDefault(); window.__luminaHardwareKey('next'); }
      else goToChapter(currentChapterIdx + 1);
    }
    if (e.key === 'ArrowLeft') {
      if (isEinkActive()) { e.preventDefault(); window.__luminaHardwareKey('prev'); }
      else goToChapter(currentChapterIdx - 1);
    }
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

// ==================== FOLDER SCANNING, SOURCE SYNC & ON-DEMAND BURST WORKERS ====================

let reconcileInFlight = false;

function isMissingOnDiskError(err) {
  if (!err) return false;
  const name = err.name || '';
  return name === 'NotFoundError' || name === 'TypeMismatchError' || name === 'InvalidStateError';
}

async function queryHandleReadPermission(handle, requestPermission = false) {
  if (!handle) return 'denied';
  try {
    if (typeof handle.queryPermission === 'function') {
      let perm = await handle.queryPermission({ mode: 'read' });
      if (perm === 'granted') return 'granted';
      if (requestPermission && typeof handle.requestPermission === 'function') {
        perm = await handle.requestPermission({ mode: 'read' });
      }
      return perm;
    }
    return 'granted';
  } catch (err) {
    if (isMissingOnDiskError(err)) return 'missing';
    return 'denied';
  }
}

async function isFileHandleMissing(fileHandle, requestPermission = false) {
  if (!fileHandle) return false;
  const perm = await queryHandleReadPermission(fileHandle, requestPermission);
  if (perm === 'missing') return true;
  if (perm !== 'granted') return false;
  try {
    await fileHandle.getFile();
    return false;
  } catch (err) {
    return isMissingOnDiskError(err);
  }
}

async function isDirectoryHandleMissing(dirHandle, requestPermission = false) {
  if (!dirHandle) return false;
  const perm = await queryHandleReadPermission(dirHandle, requestPermission);
  if (perm === 'missing') return true;
  if (perm !== 'granted') return false;
  try {
    const iter = dirHandle.values();
    await iter.next();
    return false;
  } catch (err) {
    return isMissingOnDiskError(err);
  }
}

async function pickAndImportFiles() {
  if ('showOpenFilePicker' in window) {
    try {
      const handles = await window.showOpenFilePicker({
        multiple: true,
        types: [
          {
            description: 'Электронные книги (EPUB, FB2, PDF, DOCX, MOBI, TXT)',
            accept: {
              'application/epub+zip': ['.epub'],
              'application/pdf': ['.pdf'],
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
              'application/x-mobipocket-ebook': ['.mobi', '.prc', '.azw'],
              'application/x-fictionbook+xml': ['.fb2'],
              'application/zip': ['.zip'],
              'text/plain': ['.txt'],
            },
          },
        ],
      });
      const items = [];
      for (const handle of handles) {
        const file = await handle.getFile();
        if (SUPPORTED_EXT_RE.test(file.name)) {
          items.push({ file, fileHandle: handle, sourceFolderId: null, sourceRelPath: null });
        }
      }
      if (items.length) {
        await importFilesBatch(items, items.length === 1);
      }
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
      console.warn('showOpenFilePicker fallback:', err);
    }
  }
  el('file-input').click();
}

async function pickAndScanFolder() {
  if ('showDirectoryPicker' in window) {
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
      // Если эта папка уже привязана, переиспользуем её запись вместо дубликата
      const existingFolders = await getLinkedFolders();
      let folderId = null;
      for (const f of existingFolders) {
        if (f.handle && typeof f.handle.isSameEntry === 'function') {
          try {
            if (await f.handle.isSameEntry(dirHandle)) {
              folderId = f.id;
              break;
            }
          } catch (_) {}
        }
      }
      if (!folderId) {
        folderId = `dir_${dirHandle.name}_${Date.now()}`;
        await saveLinkedFolder({ id: folderId, name: dirHandle.name, handle: dirHandle });
      }
      await renderLinkedFolders();
      await scanDirectoryHandle(dirHandle, folderId, { silent: false });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
      console.warn('DirectoryPicker fallback:', err);
    }
  }
  el('folder-input-fallback').click();
}

async function pruneBooksByIds(ids, reasonToast = null) {
  if (!ids.length) return 0;
  const idSet = new Set(ids);
  await deleteBooksByIds(ids);
  let selectionChanged = false;
  for (const id of ids) {
    if (selectedIds.delete(id)) selectionChanged = true;
  }
  if (currentBookMeta && idSet.has(currentBookMeta.id)) {
    if (currentPdfDoc?.destroy) { currentPdfDoc.destroy().catch(() => {}); }
    currentPdfDoc = null;
    currentBookMeta = null;
    currentBookToc = null;
    rawChapterCache.clear();
    bionicCache.clear();
    if (wasmReady) callWorker('clear_search_book').catch(() => {});
    el('reader-view').classList.add('hidden');
    el('library-view').classList.remove('hidden');
  }
  await refreshLibraryState();
  if (selectionChanged || selectMode) updateSelectionUI();
  if (reasonToast) showToast(reasonToast);
  return ids.length;
}

async function scanDirectoryHandle(dirHandle, folderId = null, { silent = false } = {}) {
  const entries = [];
  const skippedRelPaths = new Set();
  const skippedDirPrefixes = [];
  async function walk(handle, prefix = '') {
    for await (const entry of handle.values()) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === 'file') {
        if (SUPPORTED_EXT_RE.test(entry.name)) {
          try {
            const file = await entry.getFile();
            entries.push({
              file,
              fileHandle: entry,
              sourceFolderId: folderId,
              sourceRelPath: relPath,
            });
          } catch (err) {
            if (!isMissingOnDiskError(err)) {
              skippedRelPaths.add(relPath);
              console.warn('Read file failed (skipping prune):', relPath, err);
            }
          }
        }
      } else if (entry.kind === 'directory') {
        try {
          await walk(entry, relPath);
        } catch (err) {
          if (!isMissingOnDiskError(err)) {
            skippedDirPrefixes.push(`${relPath}/`);
            console.warn('Walk subdir failed (skipping prune):', relPath, err);
          }
        }
      }
    }
  }

  if (!silent) showToast(`Синхронизация «${dirHandle.name}»…`);
  try {
    await walk(dirHandle);
  } catch (err) {
    if (isMissingOnDiskError(err) && folderId) {
      // Вся папка удалена или носитель отключён — удаляем все связанные книги и отвязываем папку
      const folderBookIds = allBooksCache
        .filter((b) => b.sourceFolderId === folderId)
        .map((b) => b.id);
      await deleteLinkedFolder(folderId);
      await renderLinkedFolders();
      await pruneBooksByIds(
        folderBookIds,
        folderBookIds.length
          ? `Папка «${dirHandle.name}» удалена — убрано книг: ${folderBookIds.length}`
          : null
      );
      return { added: 0, removed: folderBookIds.length };
    }
    throw err;
  }

  const hasSkippedErrors = skippedRelPaths.size > 0 || skippedDirPrefixes.length > 0;

  // 1. Удаляем из базы все книги этой папки, которых больше нет на диске
  // (не трогая записи с временными ошибками чтения файла/подпапки)
  let removed = 0;
  if (folderId) {
    const presentRelPaths = new Set(entries.map((e) => e.sourceRelPath));
    const presentSigs = new Set(entries.map((e) => `${e.file.name}|${e.file.size}|${e.file.lastModified}`));
    const missingIds = allBooksCache
      .filter((b) => b.sourceFolderId === folderId)
      .filter((b) => {
        if (b.sourceRelPath) {
          if (skippedRelPaths.has(b.sourceRelPath)) return false;
          if (skippedDirPrefixes.some((pfx) => b.sourceRelPath.startsWith(pfx))) return false;
          return !presentRelPaths.has(b.sourceRelPath);
        }
        if (hasSkippedErrors) return false;
        return !presentSigs.has(b.fileSig);
      })
      .map((b) => b.id);

    if (missingIds.length) {
      removed = await pruneBooksByIds(missingIds);
    }
  }

  if (!entries.length) {
    if (!silent) {
      if (hasSkippedErrors) {
        showToast(`Не удалось прочитать часть файлов в «${dirHandle.name}»`);
      } else {
        showToast(
          removed > 0
            ? `Папка «${dirHandle.name}» пуста — удалено книг: ${removed}`
            : `В папке «${dirHandle.name}» книг не найдено`
        );
      }
    }
    return { added: 0, removed };
  }

  // 2. Привязываем sourceFolderId/fileHandle к уже импортированным книгам и импортируем новые
  const added = await importFilesBatch(entries, false, { silent });
  if (!silent && removed > 0 && added === 0) {
    showToast(`Удалено отсутствующих книг: ${removed}`);
  }
  return { added, removed };
}

/**
 * Проверяет все книги с привязкой к физическому файлу (fileHandle) или папке (sourceFolderId)
 * и автоматически удаляет те, которых больше нет на носителе.
 */
async function reconcileMissingSourceBooks({ requestPermission = false, silent = true } = {}) {
  if (reconcileInFlight) return { removed: 0, added: 0 };
  reconcileInFlight = true;
  let totalRemoved = 0;
  let totalAdded = 0;

  try {
    const books = await getAllBookMeta();
    allBooksCache = books;

    // 1. Синхронизация привязанных папок
    const folders = await getLinkedFolders();
    const checkedFolderIds = new Set();

    for (const folder of folders) {
      if (!folder.handle) continue;
      const perm = await queryHandleReadPermission(folder.handle, requestPermission);
      if (perm === 'missing') {
        const deadIds = allBooksCache
          .filter((b) => b.sourceFolderId === folder.id)
          .map((b) => b.id);
        await deleteLinkedFolder(folder.id);
        await renderLinkedFolders();
        totalRemoved += await pruneBooksByIds(deadIds);
        continue;
      }
      if (perm === 'granted') {
        const dirMissing = await isDirectoryHandleMissing(folder.handle, false);
        if (dirMissing) {
          const deadIds = allBooksCache
            .filter((b) => b.sourceFolderId === folder.id)
            .map((b) => b.id);
          await deleteLinkedFolder(folder.id);
          await renderLinkedFolders();
          totalRemoved += await pruneBooksByIds(deadIds);
          continue;
        }
        checkedFolderIds.add(folder.id);
        const res = await scanDirectoryHandle(folder.handle, folder.id, { silent: true });
        totalAdded += res?.added || 0;
        totalRemoved += res?.removed || 0;
      }
    }

    // 2. Проверка отдельных книг с сохранённым fileHandle (открытых файлом или drag-and-drop)
    const missingIndividualIds = [];
    for (const book of allBooksCache) {
      if (book.sourceFolderId && checkedFolderIds.has(book.sourceFolderId)) continue;
      if (!book.fileHandle) continue;
      const missing = await isFileHandleMissing(book.fileHandle, requestPermission);
      if (missing) missingIndividualIds.push(book.id);
    }

    if (missingIndividualIds.length) {
      totalRemoved += await pruneBooksByIds(missingIndividualIds);
    }

    if (!silent) {
      if (totalRemoved > 0 && totalAdded > 0) {
        showToast(`Синхронизация: +${totalAdded}, удалено ${totalRemoved}`);
      } else if (totalRemoved > 0) {
        showToast(`Удалено отсутствующих на диске книг: ${totalRemoved}`);
      } else if (totalAdded > 0) {
        showToast(`Добавлено новых книг: ${totalAdded}`);
      } else {
        showToast('Библиотека актуальна');
      }
    } else if (totalRemoved > 0) {
      showToast(`Убрано удалённых с диска книг: ${totalRemoved}`);
    }
  } catch (err) {
    console.warn('Reconcile failed:', err);
  } finally {
    reconcileInFlight = false;
  }
  return { removed: totalRemoved, added: totalAdded };
}

async function verifyBookSourceBeforeOpen(meta) {
  if (!meta) return true;
  if (meta.fileHandle) {
    const missing = await isFileHandleMissing(meta.fileHandle, false);
    if (missing) {
      await pruneBooksByIds([meta.id], `Файл «${meta.filename}» удалён с диска — книга убрана`);
      return false;
    }
  }
  return true;
}

async function rescanAllLinkedFolders() {
  await reconcileMissingSourceBooks({ requestPermission: true, silent: false });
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
      const affected = allBooksCache.filter((b) => b.sourceFolderId === folder.id);
      for (const b of affected) {
        b.sourceFolderId = null;
        b.sourceRelPath = null;
        await updateBookMeta(b).catch(() => {});
      }
      await renderLinkedFolders();
      if (affected.length) showToast(`Папка отвязана (книги оставлены: ${affected.length})`);
    });
    list.appendChild(chip);
  });
}

async function extractDroppedFiles(dataTransfer) {
  const itemsOut = [];
  if (dataTransfer.items) {
    const itemList = Array.from(dataTransfer.items);

    // 1. Современный File System Access API (сохраняет FileSystemFileHandle для автоудаления!)
    const supportsFsHandle = itemList.some((it) => typeof it.getAsFileSystemHandle === 'function');
    if (supportsFsHandle) {
      async function walkHandle(handle, prefix = '') {
        if (!handle) return;
        if (handle.kind === 'file') {
          const file = await handle.getFile();
          if (SUPPORTED_EXT_RE.test(file.name)) {
            itemsOut.push({
              file,
              fileHandle: handle,
              sourceFolderId: null,
              sourceRelPath: prefix ? `${prefix}/${file.name}` : file.name,
            });
          }
        } else if (handle.kind === 'directory') {
          const nextPrefix = prefix ? `${prefix}/${handle.name}` : handle.name;
          for await (const child of handle.values()) {
            await walkHandle(child, nextPrefix);
          }
        }
      }
      const handles = await Promise.all(
        itemList.map((it) => (typeof it.getAsFileSystemHandle === 'function' ? it.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null)))
      );
      for (const h of handles) {
        if (h) await walkHandle(h);
      }
      if (itemsOut.length) return itemsOut;
    }

    // 2. Fallback для Safari/Firefox
    const entries = [];
    for (const item of itemList) {
      const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
      if (entry) entries.push(entry);
      else if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f && SUPPORTED_EXT_RE.test(f.name)) itemsOut.push({ file: f, fileHandle: null, sourceFolderId: null, sourceRelPath: null });
      }
    }
    async function walkEntry(entry) {
      if (entry.isFile) {
        const file = await new Promise((res) => entry.file(res, () => res(null)));
        if (file && SUPPORTED_EXT_RE.test(file.name)) {
          itemsOut.push({ file, fileHandle: null, sourceFolderId: null, sourceRelPath: null });
        }
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        while (true) {
          const batch = await new Promise((res) => reader.readEntries(res, () => res([])));
          if (!batch.length) break;
          for (const child of batch) await walkEntry(child);
        }
      }
    }
    for (const e of entries) await walkEntry(e);
  } else if (dataTransfer.files) {
    for (const f of dataTransfer.files) {
      if (SUPPORTED_EXT_RE.test(f.name)) {
        itemsOut.push({ file: f, fileHandle: null, sourceFolderId: null, sourceRelPath: null });
      }
    }
  }
  return itemsOut;
}

/**
 * Elastic On-Demand Worker Pool:
 * Принимает массив File или объектов { file, fileHandle, sourceFolderId, sourceRelPath }.
 */
async function importFilesBatch(rawItems, autoOpenSingle = false, { silent = false } = {}) {
  if (!wasmReady) {
    if (!silent) showToast('WASM ещё не инициализирован');
    return 0;
  }

  const normalized = rawItems.map((it) =>
    it instanceof File
      ? { file: it, fileHandle: null, sourceFolderId: null, sourceRelPath: null }
      : it
  );

  const existingBySig = new Map(allBooksCache.filter((b) => b.fileSig).map((b) => [b.fileSig, b]));
  const queue = [];

  for (const item of normalized) {
    const f = item.file;
    const sig = `${f.name}|${f.size}|${f.lastModified}`;
    const prev = existingBySig.get(sig);
    if (prev) {
      // Обновляем привязку к файлу/папке для уже существующей книги (миграция старых записей)
      let changed = false;
      if (item.fileHandle && !prev.fileHandle) { prev.fileHandle = item.fileHandle; changed = true; }
      if (item.sourceFolderId && !prev.sourceFolderId) { prev.sourceFolderId = item.sourceFolderId; changed = true; }
      if (item.sourceRelPath && !prev.sourceRelPath) { prev.sourceRelPath = item.sourceRelPath; changed = true; }
      if (changed) await updateBookMeta(prev).catch(() => {});
    } else {
      queue.push(item);
    }
  }

  if (!queue.length) {
    if (!silent) showToast('Все книги из этой папки уже добавлены');
    return 0;
  }

  cancelImportFlag = false;
  const total = queue.length;
  let done = 0;
  let added = 0;
  let lastOpenedMeta = null;

  const progressBox = el('import-progress');
  const progressText = el('import-progress-text');
  const barFill = el('import-bar-fill');
  if (total > 1 && !silent) {
    progressBox.classList.remove('hidden');
    barFill.style.width = '0%';
  }

  const isMobileUa = /iPad|iPhone|iPod|Android/i.test(navigator.userAgent);
  const lowRamMode = isLowPowerMode();
  const maxPool = primaryWorker
    ? (lowRamMode ? 1 : (isMobileUa ? 2 : Math.min(navigator.hardwareConcurrency || 2, 4)))
    : 1;
  const desiredWorkers = Math.min(maxPool, total);
  const burstWorkers = [];
  for (let i = 1; i < desiredWorkers; i++) {
    burstWorkers.push(spawnWasmWorker());
  }
  const activeWorkers = primaryWorker ? [primaryWorker, ...burstWorkers] : [null];
  let nextIdx = 0;

  async function runWorkerSlot(worker) {
    while (nextIdx < total && !cancelImportFlag) {
      const item = queue[nextIdx++];
      const file = item.file;
      try {
        if (!silent) {
          if (total > 1) progressText.textContent = `Импорт: ${done + 1} / ${total} — ${file.name}`;
          else showToast(`Обработка ${file.name}…`);
        }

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
          fileHandle: item.fileHandle || null,
          sourceFolderId: item.sourceFolderId || null,
          sourceRelPath: item.sourceRelPath || null,
          metadata,
          chapterCount: chapters.length,
          lastChapter: 0,
          lastScrollRatio: 0,
          lastOpened: Date.now(),
        };
        await saveBookOptimized(metaRecord, chapters, rawPdfBytes, { lowRam: lowRamMode });
        lastOpenedMeta = metaRecord;
        added++;
      } catch (err) {
        console.warn('Skip file:', file.name, err);
      } finally {
        done++;
        if (total > 1 && !silent) barFill.style.width = `${Math.round((done / total) * 100)}%`;
      }
    }
  }

  try {
    await Promise.all(activeWorkers.map((w) => runWorkerSlot(w)));
  } finally {
    burstWorkers.forEach((w) => terminateWorkerSafe(w));
    progressBox.classList.add('hidden');
    if (lowRamMode) maybeRecyclePrimaryWorker(24 * 1024 * 1024);
  }

  await refreshLibraryState();

  if (!silent && added > 0) {
    showToast(added === 1 ? `Добавлено: ${lastOpenedMeta.metadata.title}` : `Добавлено новых книг: ${added}`);
  }
  if (autoOpenSingle && added === 1 && lastOpenedMeta) {
    await openReader(lastOpenedMeta);
  }
  return added;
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

  const pdf = await lib.getDocument({ data: bytes.slice(), disableAutoFetch: true, disableStream: true }).promise;
  try {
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
  } finally {
    await pdf.destroy().catch(() => {});
  }
}

async function extractSinglePdfPageHtml(pageNum) {
  const key = `${currentBookMeta.id}:${pageNum}`;
  if (pdfPageTextCache.has(key)) return pdfPageTextCache.get(key);
  if (!currentPdfDoc) {
    return '<p>Для отображения PDF необходима сборка через GitHub Actions (встраивает локальный PDF.js).</p>';
  }

  const page = await currentPdfDoc.getPage(pageNum);
  const tc = await page.getTextContent();
  try { page.cleanup?.(); } catch {}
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

  const cacheLim = getCacheLimit();
  while (pdfPageTextCache.size >= cacheLim) {
    pdfPageTextCache.delete(pdfPageTextCache.keys().next().value);
  }
  pdfPageTextCache.set(key, html);
  return html;
}

// ==================== PER-CHAPTER READER & PREFETCH ====================

async function loadRawChapterCached(bookId, idx) {
  if (rawChapterCache.has(idx)) return rawChapterCache.get(idx);
  const html = await getChapterHtml(bookId, idx);
  const cacheLim = getCacheLimit();
  while (rawChapterCache.size >= cacheLim) {
    rawChapterCache.delete(rawChapterCache.keys().next().value);
  }
  rawChapterCache.set(idx, html);
  return html;
}

async function openReader(meta) {
  const stillExists = await verifyBookSourceBeforeOpen(meta);
  if (!stillExists) return;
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
      const pdfData = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
      const lowMemPdf = isLowPowerMode();
      currentPdfDoc = await lib.getDocument({
        data: pdfData,
        disableAutoFetch: lowMemPdf,
        disableStream: lowMemPdf,
        isEvalSupported: false,
        maxImageSize: lowMemPdf ? 2048 * 2048 : -1,
      }).promise;
    }
  }

  el('library-view').classList.remove('active');
  el('reader-view').classList.add('active');
  syncAndroidReaderState();
  el('reader-book-title').textContent = meta.metadata.title;
  const rawLang = String(meta.metadata.language || 'ru').trim().replace('_', '-').toLowerCase();
  const langMap = { rus: 'ru', eng: 'en', deu: 'de', ger: 'de', fra: 'fr', fre: 'fr', spa: 'es', ukr: 'uk', bel: 'be', ita: 'it', por: 'pt', pol: 'pl' };
  const normLang = langMap[rawLang] || langMap[rawLang.slice(0, 3)] || rawLang.slice(0, 5) || 'ru';
  el('reader-content').lang = normLang;

  if (prefs.wakeLock) acquireWakeLock();
  const prevOpened = meta.lastOpened;
  startFlowTracker();
  startGhostPacerSession(meta);
  buildToc();
  await renderCurrentChapter(true);
  maybeShowReentryCard({ ...meta, lastOpened: prevOpened });
}

function closeReader() {
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.setImmersiveMode === 'function') {
      window.AndroidBridge.setImmersiveMode(false);
    }
  } catch {}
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
  pruneMemoryCaches(false);
  rawChapterCache.clear();
  bionicCache.clear();
  pdfPageTextCache.clear();
  const rc = el('reader-content');
  if (rc) rc.innerHTML = '';
  const tl = el('toc-list');
  if (tl) tl.innerHTML = '';
  el('reader-view').classList.remove('active');
  el('library-view').classList.add('active');
  syncAndroidReaderState();
  refreshLibraryState();
  if (isLowPowerMode()) maybeRecyclePrimaryWorker(24 * 1024 * 1024);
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
  noteEinkPageTurn();
}

async function getTransformedHtmlCached(rawHtml, chIdx) {
  if (!prefs.bionicEnabled && !prefs.chunking && !prefs.dialogues && !prefs.anchors && !prefs.sfDim && !prefs.sfLead) return rawHtml;
  const key = `${chIdx}:${prefs.chunking ? 1 : 0}:${prefs.dialogues ? 1 : 0}:${prefs.anchors ? 1 : 0}:${prefs.sfDim ? 1 : 0}:${prefs.sfLead ? 1 : 0}:${prefs.bionicEnabled ? 1 : 0}:${prefs.bionicFixation}:${prefs.bionicSaccade}`;
  if (bionicCache.has(key)) return bionicCache.get(key);

  const transformed = await callWorker('transform', {
    html: rawHtml,
    chunking: Boolean(prefs.chunking),
    dialogues: Boolean(prefs.dialogues),
    anchors: Boolean(prefs.anchors),
    maxSentences: 2,
    sfDim: Boolean(prefs.sfDim),
    sfLead: Boolean(prefs.sfLead),
    bionic: Boolean(prefs.bionicEnabled),
    fixation: prefs.bionicFixation / 100,
    saccade: prefs.bionicSaccade,
  });

  // Keep at most 1 transformed HTML string in low-RAM mode (already mounted in DOM!)
  const cacheLim = isLowPowerMode() ? 1 : getCacheLimit();
  while (bionicCache.size >= cacheLim) {
    bionicCache.delete(bionicCache.keys().next().value);
  }
  bionicCache.set(key, transformed);
  return transformed;
}

function scheduleNextChapterPrefetch() {
  if (!currentBookMeta || !currentBookToc || !wasmReady || isLowPowerMode()) return;
  const total = currentBookToc.chaptersMeta.length;
  const lite = false;
  const targets = (lite ? [currentChapterIdx + 1] : [currentChapterIdx + 1, currentChapterIdx - 1])
    .filter((i) => i >= 0 && i < total);
  if (!targets.length) return;
  const bookId = currentBookMeta.id;

  const run = async () => {
    for (const idx of targets) {
      try {
        const html = await loadRawChapterCached(bookId, idx);
        if (!lite && (prefs.bionicEnabled || prefs.chunking || prefs.dialogues || prefs.anchors || prefs.sfDim || prefs.sfLead) && html) {
          await getTransformedHtmlCached(html, idx);
        }
      } catch {}
    }
  };
  if ('requestIdleCallback' in window) window.requestIdleCallback(run, { timeout: lite ? 1800 : 1000 });
  else setTimeout(run, lite ? 450 : 180);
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

    let rawHtml = null;
    try {
      rawHtml = await loadRawChapterCached(currentBookMeta.id, currentChapterIdx);
    } catch (err) {
      console.error('Chapter load error:', err);
      showToast('Не удалось прочитать главу — попробуйте переимпортировать книгу');
      rawHtml = `<p class="muted">Не удалось загрузить текст этой главы из локального хранилища (${escapeHtmlJs(err?.message || 'ошибка чтения')}). Попробуйте удалить книгу и импортировать файл заново.</p>`;
    }
    if (gen !== renderGeneration) return;

    if (rawHtml === null && currentBookMeta.metadata.format === 'PDF') {
      rawHtml = await extractSinglePdfPageHtml(currentChapterIdx + 1);
    }

    let html = rawHtml || '';
    if ((prefs.bionicEnabled || prefs.chunking || prefs.dialogues || prefs.anchors || prefs.sfDim || prefs.sfLead) && wasmReady) {
      html = await getTransformedHtmlCached(html, currentChapterIdx);
    }
    if (gen !== renderGeneration) return;

    contentEl.classList.remove('chapter-animate');
    contentEl.innerHTML = html;
    contentEl.querySelectorAll('img').forEach((img) => {
      img.loading = 'lazy';
      img.decoding = 'async';
      applyKaleidoFilterToImage(img);
    });
    if (!isLowPowerMode()) {
      void contentEl.offsetWidth;
      contentEl.classList.add('chapter-animate');
    }
    const plainText = (contentEl.textContent || '').trim();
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
          firstMark.scrollIntoView({ behavior: isEinkActive() ? 'auto' : 'smooth', block: 'center' });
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
    scheduleScreensaverCoverSync(1200);
    updateEinkMiniStatus();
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

function autoCropPdfCanvas(canvas, dpr) {
  if (!canvas || !prefs.pdfAutoCrop) return;
  try {
    const w = canvas.width;
    const h = canvas.height;
    if (w < 100 || h < 100) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const data = ctx.getImageData(0, 0, w, h).data;
    const step = Math.max(2, Math.floor(w / 180));
    let minX = w, maxX = 0, minY = h, maxY = 0;
    for (let y = 0; y < h; y += step) {
      const row = y * w * 4;
      for (let x = 0; x < w; x += step) {
        const off = row + x * 4;
        // Detect non-white ink pixel
        if (data[off] < 238 || data[off + 1] < 238 || data[off + 2] < 238) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX <= minX || maxY <= minY) return;
    const padX = Math.round(w * 0.025);
    const padY = Math.round(h * 0.02);
    const sx = Math.max(0, minX - padX);
    const sy = Math.max(0, minY - padY);
    const sw = Math.min(w - sx, (maxX - minX) + padX * 2);
    const sh = Math.min(h - sy, (maxY - minY) + padY * 2);
    // Only crop if margins actually waste >= 8% of width or height
    if (sw > w * 0.92 && sh > h * 0.92) return;
    const cropped = ctx.getImageData(sx, sy, sw, sh);
    canvas.width = sw;
    canvas.height = sh;
    ctx.putImageData(cropped, 0, 0);
    const cssW = Math.min(window.innerWidth - 16, 920);
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${Math.round((sh / sw) * cssW)}px`;
  } catch {}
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
  const maxDpr = isLowPowerMode() ? 1.15 : (isIosDev ? 1.75 : 2);
  const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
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
    autoCropPdfCanvas(canvas, dpr);
    applyKaleidoFilterToCanvas(canvas);
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') console.warn('PDF render:', err);
  } finally {
    currentPdfRenderTask = null;
    try { page.cleanup?.(); } catch {}
  }
}

function disconnectBeeLineObserver() {
  if (beelineObserver) {
    beelineObserver.disconnect();
    beelineObserver = null;
  }
}

function parseCssColorToRgb(cssColor) {
  const s = String(cssColor || '').trim();
  if (!s) return null;
  if (s.startsWith('#')) {
    const h = s.slice(1);
    if (h.length === 3) {
      return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
    }
    if (h.length >= 6) {
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
  }
  const m = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return null;
}

function getActiveTextBaseRgb(darkMode) {
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--text');
    const parsed = parseCssColorToRgb(raw);
    if (parsed && parsed.every((v) => Number.isFinite(v))) return parsed;
  } catch {}
  return darkMode ? [230, 232, 238] : [28, 30, 35];
}

function mixRgb(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function getBeeLinePaletteRgb(palette, darkMode) {
  const theme = getEffectiveTheme();
  if (theme === 'eink') {
    // High-contrast monochrome gradient for Carta E-Ink (avoids muddy identical mid-greys)
    return [[0, 0, 0], [45, 45, 45], [105, 105, 105]];
  }
  const base = getActiveTextBaseRgb(darkMode);
  if (theme === 'kaleido') {
    // Vivid Kaleido 3 CFA-safe primaries (compensates for 4096-color passive filter washout)
    let ka, kb;
    switch (palette) {
      case 'ocean': ka = [0, 74, 153]; kb = [0, 122, 94]; break;
      case 'sunset': ka = [196, 48, 0]; kb = [110, 0, 184]; break;
      case 'grayscale': ka = [0, 0, 0]; kb = [96, 96, 96]; break;
      case 'night': ka = [26, 48, 178]; kb = [0, 118, 118]; break;
      default: ka = [0, 56, 184]; kb = [192, 0, 0]; break;
    }
    return [ka, [0, 0, 0], kb];
  }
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
  const intensityMap = { soft: 0.55, balanced: 0.82, vivid: 1.0 };
  const strength = intensityMap[prefs.beelineIntensity] ?? 0.82;
  if (strength < 1.0) {
    a = mixRgb(base, a, strength);
    b = mixRgb(base, b, strength);
  }
  return [a, base, b];
}

function groupElementsIntoVisualLines(words) {
  const lines = [];
  let curLine = [];
  let refCenterY = null;
  let refHeight = 20;

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const rect = w.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const centerY = rect.top + rect.height * 0.5;
    const tolerance = Math.max(6, Math.round(Math.min(refHeight, rect.height) * 0.48));
    if (refCenterY === null || Math.abs(centerY - refCenterY) <= tolerance) {
      curLine.push({ el: w, left: rect.left, right: rect.right });
      if (refCenterY === null) {
        refCenterY = centerY;
        refHeight = rect.height;
      } else {
        refCenterY = refCenterY * 0.75 + centerY * 0.25;
      }
    } else {
      lines.push(curLine);
      curLine = [{ el: w, left: rect.left, right: rect.right }];
      refCenterY = centerY;
      refHeight = rect.height;
    }
  }
  if (curLine.length) lines.push(curLine);
  return lines;
}

function paintBeeLineWordsSync(flatEls, lineIdxArr, progArr, palette, darkMode) {
  const [colorA, base, colorB] = getBeeLinePaletteRgb(palette, darkMode);
  const b0 = base[0], b1 = base[1], b2 = base[2];
  for (let i = 0, len = flatEls.length; i < len; i++) {
    const even = (lineIdxArr[i] & 1) === 0;
    const s = even ? colorA : colorB;
    const e = even ? colorB : colorA;
    const p = progArr[i];
    let r, g, b;
    if (p < 0.5) {
      const t = p * 2;
      r = (s[0] + (b0 - s[0]) * t + 0.5) | 0;
      g = (s[1] + (b1 - s[1]) * t + 0.5) | 0;
      b = (s[2] + (b2 - s[2]) * t + 0.5) | 0;
    } else {
      const t = (p - 0.5) * 2;
      r = (b0 + (e[0] - b0) * t + 0.5) | 0;
      g = (b1 + (e[1] - b1) * t + 0.5) | 0;
      b = (b2 + (e[2] - b2) * t + 0.5) | 0;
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

  const blockIndexMap = new Map();
  blocks.forEach((b, i) => blockIndexMap.set(b, i));
  const blockLineCounts = new Array(blocks.length).fill(null);

  if (forceRecolor) blocks.forEach((b) => delete b.dataset.blColored);

  beelineObserver = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((entry) => entry.isIntersecting && !entry.target.dataset.blColored)
        .map((entry) => entry.target)
        .sort((a, b) => (blockIndexMap.get(a) ?? 0) - (blockIndexMap.get(b) ?? 0));
      if (!visible.length) return;

      // Phase 1 (Batch DOM Write): wrap all newly visible blocks before any layout read
      visible.forEach((block) => {
        block.dataset.blColored = '1';
        wrapBlockWords(block);
      });

      // Phase 2 (Single Frame Batch Read + Instant Sync Paint)
      requestAnimationFrame(() => {
        const flatEls = [];
        const lineIdxArr = [];
        const progArr = [];

        for (const block of visible) {
          const words = block.querySelectorAll('.bl-word');
          if (!words.length) continue;
          const lines = groupElementsIntoVisualLines(words);
          const bIdx = blockIndexMap.get(block) ?? 0;

          // Compute deterministic starting parity from preceding blocks
          let startParity = bIdx;
          for (let prev = bIdx - 1; prev >= 0; prev--) {
            if (blockLineCounts[prev] !== null) {
              startParity = 0;
              for (let k = 0; k < bIdx; k++) {
                startParity += blockLineCounts[k] !== null ? blockLineCounts[k] : 1;
              }
              break;
            }
          }
          blockLineCounts[bIdx] = lines.length;

          for (let l = 0; l < lines.length; l++) {
            const line = lines[l];
            const minLeft = line[0].left;
            const spanW = Math.max(1, line[line.length - 1].right - minLeft);
            const gLine = startParity + l;
            for (let j = 0; j < line.length; j++) {
              const item = line[j];
              flatEls.push(item.el);
              lineIdxArr.push(gLine);
              progArr.push(
                line.length === 1
                  ? 0
                  : Math.max(0, Math.min(1, ((item.left + item.right) * 0.5 - minLeft) / spanW))
              );
            }
          }
        }

        if (!flatEls.length) return;
        paintBeeLineWordsSync(flatEls, lineIdxArr, progArr, prefs.beelinePalette, isEffectiveDarkMode());
      });
    },
    { root: el('reader-scroll'), rootMargin: isLowPowerMode() ? '160px 0px 160px 0px' : '450px 0px 450px 0px', threshold: 0.01 }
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
    if (parent && (parent.classList.contains('br-lead') || parent.classList.contains('br-tail') || parent.classList.contains('sf-dim') || parent.classList.contains('sf-lead'))) {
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
  const text = el('reader-content')?.textContent || '';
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
    const totalCh = currentBookToc.chaptersMeta.length;
    let hits = [];
    if (isLowPowerMode() || totalCh > 25) {
      // Streaming batch search: never loads full book JSON into RAM at once (safe on 1GB RAM)
      const BATCH = 6;
      const MAX_HITS = 80;
      for (let start = 0; start < totalCh && hits.length < MAX_HITS; start += BATCH) {
        const end = Math.min(totalCh, start + BATCH);
        statusEl.textContent = `Поиск: ${end} / ${totalCh} гл.…`;
        const sliceHtml = await getChaptersRange(currentBookMeta.id, start, end);
        const batchJson = await callWorker('search_batch', {
          chaptersJson: JSON.stringify(sliceHtml),
          startIndex: start,
          query,
          maxHits: MAX_HITS - hits.length,
        });
        const batchHits = JSON.parse(batchJson);
        if (batchHits.length) hits.push(...batchHits);
      }
    } else {
      if (searchCachedBookId !== currentBookMeta.id) {
        const chapters = await getAllChaptersForBook(currentBookMeta.id, totalCh);
        await callWorker('set_search_book', { bookId: currentBookMeta.id, chaptersJson: JSON.stringify(chapters) });
        searchCachedBookId = currentBookMeta.id;
      }
      const hitsJson = await callWorker('search', { bookId: currentBookMeta.id, query });
      hits = JSON.parse(hitsJson);
    }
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
  const excerpt = selectedText || (el('reader-content')?.textContent || '').trim().slice(0, 110);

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

let activeTtsLang = 'ru-RU';
const HAS_ANDROID_TTS = () => Boolean(window.AndroidBridge && typeof window.AndroidBridge.ttsSpeak === 'function');

window.__luminaNativeTtsDone = () => {
  if (ttsSpeaking) speakNextTtsChunk(activeTtsLang);
};
window.__luminaNativeTtsError = () => {
  if (ttsSpeaking) stopTts();
};

function stopTts() {
  ttsSpeaking = false;
  syncAndroidReaderState();
  swipeTtsPlaying = false;
  ttsChunks = [];
  ttsChunkIdx = 0;
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.ttsStop === 'function') {
      window.AndroidBridge.ttsStop();
    }
  } catch {}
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
  activeTtsLang = lang;
  const chunkText = ttsChunks[ttsChunkIdx++];
  if (HAS_ANDROID_TTS()) {
    window.AndroidBridge.ttsSpeak(chunkText, lang, Number(prefs.ttsRate ?? 1.0));
    return;
  }
  const utter = new SpeechSynthesisUtterance(chunkText);
  utter.rate = prefs.ttsRate ?? 1.0;
  utter.lang = lang;
  utter.onend = () => speakNextTtsChunk(lang);
  utter.onerror = (ev) => {
    if (ev?.error !== 'canceled' && ev?.error !== 'interrupted') stopTts();
  };
  window.speechSynthesis.speak(utter);
}

function toggleTts() {
  const useNative = HAS_ANDROID_TTS();
  if (!useNative && !('speechSynthesis' in window)) {
    showToast('Озвучка не поддерживается устройством');
    return;
  }
  if (ttsSpeaking) {
    stopTts();
    return;
  }
  const text = (el('reader-content')?.textContent || '').trim();
  if (!text) { showToast('Нет текста для озвучки'); return; }

  let wasSpeaking = false;
  if (useNative) {
    try { window.AndroidBridge.ttsStop?.(); } catch {}
  } else {
    wasSpeaking = window.speechSynthesis.speaking || window.speechSynthesis.pending;
    window.speechSynthesis.cancel();
  }
  ttsChunks = splitTextForTts(text);
  ttsChunkIdx = 0;
  const lang = /[а-яА-ЯёЁ]/.test(text.slice(0, 200)) ? 'ru-RU' : 'en-US';
  activeTtsLang = lang;
  ttsSpeaking = true;
  syncAndroidReaderState();
  setNoiseDucking(true);
  el('btn-tts-toggle').textContent = '⏸ Остановить озвучку';
  if (wasSpeaking) setTimeout(() => speakNextTtsChunk(lang), 35);
  else speakNextTtsChunk(lang);
}

// 4. Screen Wake Lock API
async function acquireWakeLock() {
  if (!prefs.wakeLock) return;
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.setKeepScreenOn === 'function') {
      window.AndroidBridge.setKeepScreenOn(true);
    }
  } catch {}
  if (!('wakeLock' in navigator)) return;
  try { wakeLockSentinel = await navigator.wakeLock.request('screen'); } catch {}
}
function releaseWakeLock() {
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.setKeepScreenOn === 'function') {
      window.AndroidBridge.setKeepScreenOn(false);
    }
  } catch {}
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
  if (window.AndroidBridge && typeof window.AndroidBridge.saveTextFile === 'function') {
    window.AndroidBridge.saveTextFile(filename, mime || 'text/plain', String(content ?? ''));
    return;
  }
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

  document.querySelectorAll('#perf-mode-group button').forEach((btn) => {
    btn.addEventListener('click', () => {
      prefs.perfMode = btn.dataset.perf || 'auto';
      persistPrefs(false, false);
      if (isLowPowerMode()) pruneMemoryCaches(true);
    });
  });

  el('btn-eink-refresh-now')?.addEventListener('click', () => {
    triggerEinkFullRefresh();
  });
  document.querySelectorAll('#eink-refresh-group button').forEach((btn) => {
    btn.addEventListener('click', () => {
      prefs.einkRefreshEvery = Number(btn.dataset.refresh || 0);
      einkPageTurnCounter = 0;
      persistPrefs(false, false);
    });
  });
  el('toggle-kaleido-derainbow')?.addEventListener('change', (e) => {
    prefs.kaleidoDerainbow = e.target.checked;
    persistPrefs(false, false);
    el('reader-content')?.querySelectorAll('img').forEach((img) => applyKaleidoFilterToImage(img));
    if (isPdfCanvasActive() && currentPdfDoc) {
      renderPdfPageCanvas(currentChapterIdx + 1).catch(() => {});
    }
  });
  el('toggle-eink-bold')?.addEventListener('change', (e) => {
    prefs.einkBold = e.target.checked;
    persistPrefs(false, true);
  });
  el('toggle-eink-cover-sleep')?.addEventListener('change', (e) => {
    prefs.einkCoverSleep = e.target.checked;
    persistPrefs(false, false);
    if (prefs.einkCoverSleep && currentBookMeta) syncScreensaverCoverNow(true);
  });
  el('btn-eink-cover-now')?.addEventListener('click', () => {
    syncScreensaverCoverNow(true);
  });
  el('toggle-pdf-autocrop')?.addEventListener('change', (e) => {
    prefs.pdfAutoCrop = e.target.checked;
    persistPrefs(false, false);
    if (isPdfCanvasActive() && currentPdfDoc) {
      renderPdfPageCanvas(currentChapterIdx + 1).catch(() => {});
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && prefs.einkCoverSleep && currentBookMeta) {
      syncScreensaverCoverNow(false);
    }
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
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(sel);
    } else {
      const ta = document.createElement('textarea');
      ta.value = sel;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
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
      spotlightActiveEl.scrollIntoView({ behavior: isEinkActive() ? 'auto' : 'smooth', block: 'center' });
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
    const text = (node.textContent || '').trim();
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
  if (pendingSplitSlides.length && wasmReady && (prefs.bionicEnabled || prefs.dialogues || prefs.anchors || prefs.sfDim || prefs.sfLead)) {
    try {
      const sep = '<!--LUMINA_BATCH_SPLIT-->';
      const joined = pendingSplitSlides.map((p) => p.html).join(sep);
      const transformed = await callWorker('transform', {
        html: joined,
        sfDim: Boolean(prefs.sfDim),
        sfLead: Boolean(prefs.sfLead),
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
    slide.innerHTML = `<div class="swipe-card-inner ${prefs.dialogues ? 'dialogues-on' : ''} ${prefs.bionicEnabled ? 'bionic-active' : ''}">${badge}${item.html}</div>`;
    slide.querySelectorAll('img').forEach((img) => applyKaleidoFilterToImage(img));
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
  return (slide?.textContent || '').trim();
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
      track.scrollBy({ top: track.clientHeight, behavior: isEinkActive() ? 'auto' : 'smooth' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      track.scrollBy({ top: -track.clientHeight, behavior: isEinkActive() ? 'auto' : 'smooth' });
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

    const lines = groupElementsIntoVisualLines(words);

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
  quiet: {
    theme: 'sepia',
    autoTheme: false,
    warmth: 8,
    brightness: 100,
    font: 'golos',
    fontSize: 19,
    lineHeight: 1.78,
    maxWidth: 640,
    paraGap: 1.25,
    letterSpacing: 0.15,
    wordSpacing: 0.04,
    chunking: true,
    anchors: false,
    sfDim: true,
    sfLead: true,
    sfNarrow: true,
    bionicEnabled: false,
    beelineEnabled: false,
    focusRuler: false,
    spotlight: false,
    dialogues: false,
    blurReveal: false,
    antiZoneOut: false,
    activePreset: 'quiet',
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
    sfDim: false,
    sfLead: false,
    sfNarrow: false,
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
  const keepEinkTheme = isEinkActive() ? getEffectiveTheme() : null;
  Object.assign(prefs, preset);
  if (keepEinkTheme === 'kaleido' || keepEinkTheme === 'eink') {
    // Preserve pure E-Ink / Kaleido theme & zero warmth overlay (warmth drops Kaleido 3 text from 300 PPI to 150 PPI)
    prefs.theme = keepEinkTheme;
    prefs.autoTheme = false;
    prefs.warmth = 0;
    prefs.brightness = 100;
    prefs.blurReveal = false;
  }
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
        node.scrollIntoView({ behavior: isEinkActive() ? 'auto' : 'smooth', block: 'center' });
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
  const tickStepSec = isEinkActive() ? 30 : (isLowPowerMode() ? 10 : 1);
  flowTickInterval = setInterval(() => {
    if (!currentBookMeta || document.hidden) return;
    flowStreakSec += tickStepSec;
    // Skip DOM repaint when E-Ink is in full-screen chrome-hidden mode (zero idle repaints/CPU)
    if (isEinkActive() && el('reader-view')?.classList.contains('chrome-hidden')) return;
    renderFlowAura();
  }, tickStepSec * 1000);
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
          nextSlide.scrollIntoView({ behavior: isEinkActive() ? 'auto' : 'smooth', block: 'start' });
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
    const txt = (n.textContent || '').replace(/\s+/g, ' ').trim();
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
    best = (candidates[0].textContent || '').replace(/\s+/g, ' ').trim();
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
    const text = (b.textContent || '').trim();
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
      const txt = (b.textContent || '').trim();
      if (!txt) return;
      const parts = txt.match(/[^.!?…]+[.!?…]+(\s|$)|[^.!?…]+$/g) || [txt];
      b.innerHTML = parts.map((p) => `<span class="tts-sent">${escapeHtmlJs(p)}</span>`).join('');
    });
    sentEls = Array.from(inner.querySelectorAll('.tts-sent'));
  }

  if (!sentEls.length) {
    const raw = (inner.textContent || '').trim();
    if (!raw) { stopTts(); return; }
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(raw);
    u.rate = prefs.ttsRate ?? 1.0;
    u.lang = /[а-яА-ЯёЁ]/.test(raw.slice(0, 120)) ? 'ru-RU' : 'en-US';
    u.onend = () => {
      if (!swipeTtsPlaying) return;
      const next = track?.querySelector(`.swipe-slide[data-idx="${cardIdx + 1}"]`);
      if (next) {
        next.scrollIntoView({ behavior: isEinkActive() ? 'auto' : 'smooth', block: 'start' });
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
        next.scrollIntoView({ behavior: isEinkActive() ? 'auto' : 'smooth', block: 'start' });
        setTimeout(() => speakSwipeCardIndex(cardIdx + 1), 420);
      } else {
        stopTts();
      }
      return;
    }
    const elSent = sentEls[sIdx];
    elSent.classList.remove('is-hidden-phrase');
    elSent.classList.add('is-current-phrase');
    const txt = (elSent.textContent || '').trim();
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
