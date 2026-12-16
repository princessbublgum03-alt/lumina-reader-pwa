import initWasm, {
  parse_book_binary,
  detect_book_format,
  transform_bionic_html,
  chunk_paragraphs_html,
  highlight_dialogues_html,
  highlight_anchors_html,
  beeline_rgb_bytes,
  search_book_json,
  analyze_note_json,
  wasm_memory_bytes,
  engine_version,
} from './pkg/lumina_reader.js';

let initPromise = null;
let cachedSearchBookId = null;
let cachedSearchChaptersJson = null;

async function ensureInit() {
  if (!initPromise) {
    initPromise = initWasm().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
}

self.onmessage = async (event) => {
  const { id, type, payload } = event.data;
  try {
    await ensureInit();
    switch (type) {
      case 'init': {
        self.postMessage({ id, ok: true, result: engine_version() });
        break;
      }
      case 'memstats': {
        self.postMessage({ id, ok: true, result: wasm_memory_bytes() });
        break;
      }
      case 'detect': {
        const bytes = new Uint8Array(payload.buffer);
        const format = detect_book_format(payload.filename, bytes);
        self.postMessage({ id, ok: true, result: format });
        break;
      }
      case 'parse_bin': {
        const bytes = new Uint8Array(payload.buffer);
        const bin = parse_book_binary(payload.filename, bytes);
        // Zero-copy transfer of the flat binary book buffer back to main thread!
        self.postMessage({ id, ok: true, result: bin.buffer }, [bin.buffer]);
        break;
      }
      case 'transform': {
        let html = payload.html || '';
        if (payload.chunking) {
          html = chunk_paragraphs_html(html, payload.maxSentences || 2);
        }
        if (payload.dialogues) {
          html = highlight_dialogues_html(html);
        }
        if (payload.anchors) {
          html = highlight_anchors_html(html);
        }
        if (payload.bionic) {
          html = transform_bionic_html(html, payload.fixation, payload.saccade);
        }
        self.postMessage({ id, ok: true, result: html });
        break;
      }
      case 'beeline': {
        const rgb = beeline_rgb_bytes(
          payload.lineIndices,
          payload.progresses,
          payload.palette,
          payload.darkMode
        );
        self.postMessage({ id, ok: true, result: rgb }, [rgb.buffer]);
        break;
      }
      case 'analyze_note': {
        const resJson = analyze_note_json(payload.md || '');
        self.postMessage({ id, ok: true, result: resJson });
        break;
      }
      case 'set_search_book': {
        cachedSearchBookId = payload.bookId || null;
        cachedSearchChaptersJson = payload.chaptersJson || null;
        self.postMessage({ id, ok: true, result: true });
        break;
      }
      case 'clear_search_book': {
        cachedSearchBookId = null;
        cachedSearchChaptersJson = null;
        self.postMessage({ id, ok: true, result: true });
        break;
      }
      case 'search': {
        const chaptersJson =
          payload.chaptersJson ??
          (payload.bookId && payload.bookId === cachedSearchBookId ? cachedSearchChaptersJson : null);
        if (!chaptersJson) {
          throw new Error('Индекс книги не загружен');
        }
        const resJson = search_book_json(chaptersJson, payload.query);
        self.postMessage({ id, ok: true, result: resJson });
        break;
      }
      default:
        throw new Error(`Unknown worker action: ${type}`);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
