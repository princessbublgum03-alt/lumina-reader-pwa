const DB_NAME = 'lumina_reader_db';
const DB_VERSION = 6;
const STORE_META = 'library_meta';
const STORE_TOC = 'book_toc';
const STORE_CHAPTERS = 'chapters_store';
const STORE_PDF = 'pdf_blobs';
const STORE_SETTINGS = 'settings';
const STORE_FOLDERS = 'linked_folders';
const STORE_BOOKMARKS = 'bookmarks';
const STORE_NOTES = 'notes_store';
const STORE_CARDS = 'cards_store';

const HAS_GZIP = typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let dbPromise = null;
let persistRequested = false;

export async function ensurePersistentStorage() {
  if (persistRequested) return;
  persistRequested = true;
  try {
    if (navigator.storage?.persisted && navigator.storage?.persist) {
      const already = await navigator.storage.persisted();
      if (!already) await navigator.storage.persist();
    }
  } catch (_) {}
}

function openDB() {
  ensurePersistentStorage();
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_TOC)) {
        db.createObjectStore(STORE_TOC, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_CHAPTERS)) {
        const chStore = db.createObjectStore(STORE_CHAPTERS, { keyPath: 'key' });
        chStore.createIndex('by_book', 'bookId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_PDF)) {
        db.createObjectStore(STORE_PDF, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_FOLDERS)) {
        db.createObjectStore(STORE_FOLDERS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_BOOKMARKS)) {
        const bm = db.createObjectStore(STORE_BOOKMARKS, { keyPath: 'id' });
        bm.createIndex('by_book', 'bookId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_NOTES)) {
        db.createObjectStore(STORE_NOTES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_CARDS)) {
        const cs = db.createObjectStore(STORE_CARDS, { keyPath: 'id' });
        cs.createIndex('by_note', 'noteId', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try { db.close(); } catch (_) {}
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
    req.onblocked = () => {
      dbPromise = null;
      reject(new Error('База данных IndexedDB заблокирована другой вкладкой'));
    };
  });
  return dbPromise;
}

const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

async function compressString(str, lowRam = false) {
  // On iOS Safari & weak ARM e-readers (Bigme B6 Helio P35 / 1GB RAM), avoid slow stream-gzip on small/medium chapters;
  // also never gzip chapters containing already-compressed base64 images.
  const minBytes = lowRam ? 24576 : 4096;
  if (IS_IOS || !HAS_GZIP || !str || str.length < minBytes || str.includes('data:image/')) {
    return { data: str, compressed: false };
  }
  try {
    const stream = new Blob([textEncoder.encode(str)])
      .stream()
      .pipeThrough(new CompressionStream('gzip'));
    const buf = await new Response(stream).arrayBuffer();
    return { data: new Uint8Array(buf), compressed: true };
  } catch {
    return { data: str, compressed: false };
  }
}

async function decompressString(record) {
  if (!record || record.data === null || record.data === undefined) return null;
  if (!record.compressed) return record.data;
  try {
    const stream = new Blob([record.data])
      .stream()
      .pipeThrough(new DecompressionStream('gzip'));
    const buf = await new Response(stream).arrayBuffer();
    return textDecoder.decode(buf);
  } catch (err) {
    console.error('Ошибка распаковки главы из IndexedDB:', record.key, err);
    throw new Error(`Повреждённые данные главы в локальном хранилище (${record.key || 'unknown'})`);
  }
}

/**
 * Stores book metadata, lightweight TOC, individual Gzip-compressed chapters,
 * and optional raw PDF bytes in separate stores for ~5ms book opening.
 */
export async function saveBookOptimized(meta, chapters, rawPdfBytes = null, { lowRam = false } = {}) {
  // Compress chapters in bounded batches before opening the IDB transaction
  // (on 1GB RAM e-readers, batch of 2 prevents RAM/CPU spikes on 100+ chapter books)
  const preparedChapters = new Array(chapters.length);
  const COMPRESS_BATCH = lowRam ? 2 : 8;
  for (let start = 0; start < chapters.length; start += COMPRESS_BATCH) {
    const end = Math.min(chapters.length, start + COMPRESS_BATCH);
    const jobs = [];
    for (let idx = start; idx < end; idx++) {
      const ch = chapters[idx];
      if (ch.html === null) {
        preparedChapters[idx] = { key: `${meta.id}:${idx}`, bookId: meta.id, data: null, compressed: false };
      } else {
        const rawHtml = ch.html || '';
        ch.html = ''; // Release raw chapter string immediately to halve peak import RAM
        jobs.push(
          compressString(rawHtml, lowRam).then((packed) => {
            preparedChapters[idx] = {
              key: `${meta.id}:${idx}`,
              bookId: meta.id,
              data: packed.data,
              compressed: packed.compressed,
            };
          })
        );
      }
    }
    if (jobs.length) await Promise.all(jobs);
  }

  const tocEntry = {
    id: meta.id,
    hasPdf: Boolean(rawPdfBytes),
    chaptersMeta: chapters.map((ch, idx) => ({
      id: ch.id || `ch-${idx}`,
      title: ch.title || `Глава ${idx + 1}`,
    })),
  };

  const db = await openDB();
  const commitTx = (storeNames, work) => new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, 'readwrite');
    work(tx);
    const failTx = () => {
      const err = tx.error;
      if (err && err.name === 'QuotaExceededError') {
        reject(new Error('Недостаточно места в хранилище браузера (QuotaExceededError). Удалите старые книги или очистите кэш.'));
      } else {
        reject(err || new Error('Транзакция сохранения книги прервана'));
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = failTx;
    tx.onabort = failTx;
  });

  // On slow eMMC flash (lowRam e-readers), commit huge (>40 chapter) books in 30-chapter WAL chunks
  // before writing meta+toc so the book only appears once all chapters are safely on disk.
  if (lowRam && preparedChapters.length > 40) {
    const CHUNK = 30;
    for (let i = 0; i < preparedChapters.length; i += CHUNK) {
      const slice = preparedChapters.slice(i, i + CHUNK);
      await commitTx([STORE_CHAPTERS], (tx) => {
        const chStore = tx.objectStore(STORE_CHAPTERS);
        for (const item of slice) chStore.put(item);
      });
    }
    const finalStores = rawPdfBytes ? [STORE_META, STORE_TOC, STORE_PDF] : [STORE_META, STORE_TOC];
    await commitTx(finalStores, (tx) => {
      tx.objectStore(STORE_META).put(meta);
      tx.objectStore(STORE_TOC).put(tocEntry);
      if (rawPdfBytes) tx.objectStore(STORE_PDF).put({ id: meta.id, bytes: rawPdfBytes });
    });
    return meta;
  }

  const stores = rawPdfBytes
    ? [STORE_META, STORE_TOC, STORE_CHAPTERS, STORE_PDF]
    : [STORE_META, STORE_TOC, STORE_CHAPTERS];
  await commitTx(stores, (tx) => {
    tx.objectStore(STORE_META).put(meta);
    tx.objectStore(STORE_TOC).put(tocEntry);
    const chStore = tx.objectStore(STORE_CHAPTERS);
    for (const item of preparedChapters) chStore.put(item);
    if (rawPdfBytes) tx.objectStore(STORE_PDF).put({ id: meta.id, bytes: rawPdfBytes });
  });
  return meta;
}

export async function updateBookMeta(meta) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readwrite');
    tx.objectStore(STORE_META).put(meta);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function getAllBookMeta() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readonly');
    const req = tx.objectStore(STORE_META).getAll();
    req.onsuccess = () => {
      const items = req.result || [];
      items.sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getBookToc(bookId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_TOC, 'readonly');
    const req = tx.objectStore(STORE_TOC).get(bookId);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function getChapterHtml(bookId, idx) {
  const db = await openDB();
  const record = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CHAPTERS, 'readonly');
    const req = tx.objectStore(STORE_CHAPTERS).get(`${bookId}:${idx}`);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
  return decompressString(record);
}

export async function getPdfBytes(bookId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PDF, 'readonly');
    const req = tx.objectStore(STORE_PDF).get(bookId);
    req.onsuccess = () => resolve(req.result ? req.result.bytes : null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteBooksByIds(ids) {
  if (!ids.length) return;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_TOC, STORE_CHAPTERS, STORE_PDF, STORE_BOOKMARKS], 'readwrite');
    const metaStore = tx.objectStore(STORE_META);
    const tocStore = tx.objectStore(STORE_TOC);
    const chStore = tx.objectStore(STORE_CHAPTERS);
    const chIndex = chStore.index('by_book');
    const pdfStore = tx.objectStore(STORE_PDF);
    const bmStore = tx.objectStore(STORE_BOOKMARKS);
    const bmIndex = bmStore.index('by_book');

    for (const id of ids) {
      metaStore.delete(id);
      tocStore.delete(id);
      pdfStore.delete(id);
      const chCursorReq = chIndex.openKeyCursor(IDBKeyRange.only(id));
      chCursorReq.onsuccess = (ev) => {
        const cursor = ev.target.result;
        if (cursor) {
          chStore.delete(cursor.primaryKey);
          cursor.continue();
        }
      };
      const bmCursorReq = bmIndex.openKeyCursor(IDBKeyRange.only(id));
      bmCursorReq.onsuccess = (ev) => {
        const cursor = ev.target.result;
        if (cursor) {
          bmStore.delete(cursor.primaryKey);
          cursor.continue();
        }
      };
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function clearAllBooks() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_TOC, STORE_CHAPTERS, STORE_PDF, STORE_BOOKMARKS], 'readwrite');
    tx.objectStore(STORE_META).clear();
    tx.objectStore(STORE_TOC).clear();
    tx.objectStore(STORE_CHAPTERS).clear();
    tx.objectStore(STORE_PDF).clear();
    tx.objectStore(STORE_BOOKMARKS).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function saveLinkedFolder(folderRecord) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_FOLDERS, 'readwrite');
    tx.objectStore(STORE_FOLDERS).put(folderRecord);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function getLinkedFolders() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_FOLDERS, 'readonly');
    const req = tx.objectStore(STORE_FOLDERS).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteLinkedFolder(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_FOLDERS, 'readwrite');
    tx.objectStore(STORE_FOLDERS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function saveSettings(settings) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SETTINGS, 'readwrite');
    tx.objectStore(STORE_SETTINGS).put({ key: 'reader_prefs', value: settings });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function loadSettings() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SETTINGS, 'readonly');
    const req = tx.objectStore(STORE_SETTINGS).get('reader_prefs');
    req.onsuccess = () => resolve(req.result ? req.result.value : null);
    req.onerror = () => reject(req.error);
  });
}


export async function getChaptersRange(bookId, startIdx, endIdx) {
  const db = await openDB();
  const count = Math.max(0, endIdx - startIdx);
  if (!count) return [];
  const records = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CHAPTERS, 'readonly');
    const store = tx.objectStore(STORE_CHAPTERS);
    const out = new Array(count).fill(null);
    let pending = count;
    for (let i = 0; i < count; i++) {
      const req = store.get(`${bookId}:${startIdx + i}`);
      req.onsuccess = () => {
        out[i] = req.result || null;
        if (--pending === 0) resolve(out);
      };
      req.onerror = () => reject(req.error);
    }
  });
  const htmls = new Array(count);
  const BATCH = 4;
  for (let s = 0; s < count; s += BATCH) {
    const e = Math.min(count, s + BATCH);
    const jobs = [];
    for (let i = s; i < e; i++) {
      const rec = records[i];
      jobs.push(rec ? decompressString(rec).then((str) => { htmls[i] = str || ''; }) : Promise.resolve().then(() => { htmls[i] = ''; }));
    }
    await Promise.all(jobs);
  }
  return htmls;
}

export async function getAllChaptersForBook(bookId, count) {
  const db = await openDB();
  const records = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CHAPTERS, 'readonly');
    const req = tx.objectStore(STORE_CHAPTERS).index('by_book').getAll(IDBKeyRange.only(bookId));
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
  const byIdx = new Map();
  for (const rec of records) {
    const sep = rec.key.lastIndexOf(':');
    if (sep !== -1) {
      byIdx.set(Number(rec.key.slice(sep + 1)), rec);
    }
  }
  const out = new Array(count);
  const BATCH = 8;
  for (let start = 0; start < count; start += BATCH) {
    const end = Math.min(count, start + BATCH);
    const jobs = [];
    for (let i = start; i < end; i++) {
      const rec = byIdx.get(i);
      jobs.push(rec ? decompressString(rec).then((s) => { out[i] = s || ''; }) : Promise.resolve().then(() => { out[i] = ''; }));
    }
    await Promise.all(jobs);
  }
  return out;
}

export async function saveBookmark(bm) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BOOKMARKS, 'readwrite');
    tx.objectStore(STORE_BOOKMARKS).put(bm);
    tx.oncomplete = () => resolve(bm);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function getBookmarksForBook(bookId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BOOKMARKS, 'readonly');
    const idx = tx.objectStore(STORE_BOOKMARKS).index('by_book');
    const req = idx.getAll(IDBKeyRange.only(bookId));
    req.onsuccess = () => {
      const items = req.result || [];
      items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getAllBookmarks() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BOOKMARKS, 'readonly');
    const req = tx.objectStore(STORE_BOOKMARKS).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteBookmark(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BOOKMARKS, 'readwrite');
    tx.objectStore(STORE_BOOKMARKS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}


export async function saveNoteRecord(note) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NOTES, 'readwrite');
    tx.objectStore(STORE_NOTES).put(note);
    tx.oncomplete = () => resolve(note);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function getAllNotes() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NOTES, 'readonly');
    const req = tx.objectStore(STORE_NOTES).getAll();
    req.onsuccess = () => {
      const items = req.result || [];
      items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function deleteNoteAndCards(noteId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NOTES, STORE_CARDS], 'readwrite');
    tx.objectStore(STORE_NOTES).delete(noteId);
    const cStore = tx.objectStore(STORE_CARDS);
    const curReq = cStore.index('by_note').openKeyCursor(IDBKeyRange.only(noteId));
    curReq.onsuccess = (ev) => {
      const cursor = ev.target.result;
      if (cursor) {
        cStore.delete(cursor.primaryKey);
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function syncCardsForNote(noteId, extractedCards) {
  const db = await openDB();
  const existing = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CARDS, 'readonly');
    const req = tx.objectStore(STORE_CARDS).index('by_note').getAll(IDBKeyRange.only(noteId));
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });

  const existingById = new Map(existing.map((c) => [c.id, c]));
  const keepIds = new Set();
  const now = Date.now();
  const toPut = [];

  for (const ec of extractedCards) {
    const cardId = `${noteId}:${ec.local_key}`;
    keepIds.add(cardId);
    const prev = existingById.get(cardId);
    if (prev) {
      toPut.push({ ...prev, front: ec.front, back: ec.back });
    } else {
      toPut.push({
        id: cardId,
        noteId,
        front: ec.front,
        back: ec.back,
        reps: 0,
        intervalDays: 0,
        ease: 2.5,
        dueAt: now,
      });
    }
  }

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CARDS, 'readwrite');
    const store = tx.objectStore(STORE_CARDS);
    for (const old of existing) {
      if (!keepIds.has(old.id)) store.delete(old.id);
    }
    for (const card of toPut) store.put(card);
    tx.oncomplete = () => resolve(toPut.length);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function getAllCards() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CARDS, 'readonly');
    const req = tx.objectStore(STORE_CARDS).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCardRecord(card) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CARDS, 'readwrite');
    tx.objectStore(STORE_CARDS).put(card);
    tx.oncomplete = () => resolve(card);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}
