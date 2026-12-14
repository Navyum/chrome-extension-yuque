/**
 * Persistent export history backed by IndexedDB.
 *
 * Kept separate from the running task state in chrome.storage.local so that
 * it survives "reset", new file-info fetches and browser restarts.
 *
 * Stores:
 *   files - one record per downloaded relative path:
 *           { path, downloadId, savedAt }
 *   docs  - one record per exported document + target path:
 *           { key, docId, path, updatedAt, exportedAt }
 *   tasks - one record per finished export run (for batch history):
 *           { id, startedAt, finishedAt, mode, total, success, failed, skipped }
 */

const DB_NAME = 'yuqueout-export-history';
const DB_VERSION = 1;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('files')) {
        db.createObjectStore('files', { keyPath: 'path' });
      }
      if (!db.objectStoreNames.contains('docs')) {
        const docs = db.createObjectStore('docs', { keyPath: 'key' });
        docs.createIndex('docId', 'docId', { unique: false });
      }
      if (!db.objectStoreNames.contains('tasks')) {
        db.createObjectStore('tasks', { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(request.error);
    };
  });
  return dbPromise;
}

function runRequest(storeName, mode, fn) {
  return openDb().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const request = fn(tx.objectStore(storeName));
    let result;
    if (request) request.onsuccess = () => { result = request.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

function docKey(docId, path) {
  return `${docId}|${path}`;
}

/** Remember which download produced a given relative path. */
export async function recordDownloadedFile(path, downloadId) {
  if (!path || typeof downloadId !== 'number') return;
  try {
    await runRequest('files', 'readwrite', store => store.put({ path, downloadId, savedAt: Date.now() }));
  } catch {}
}

/** Record a document as successfully exported to `path`. */
export async function recordExportedDoc(file, path) {
  if (!file?.id || !path) return;
  try {
    await runRequest('docs', 'readwrite', store => store.put({
      key: docKey(file.id, path),
      docId: file.id,
      path,
      updatedAt: file.updatedAt || null,
      exportedAt: Date.now(),
    }));
  } catch {}
}

const MAX_TASK_RECORDS = 200;

/** Append a finished export run to the batch history, keeping only the newest records. */
export async function recordExportTask(task) {
  try {
    await runRequest('tasks', 'readwrite', store => store.put(task));
    await pruneExportTasks(MAX_TASK_RECORDS);
  } catch {}
}

async function pruneExportTasks(limit) {
  const tasks = await runRequest('tasks', 'readonly', store => store.getAll());
  if (!Array.isArray(tasks) || tasks.length <= limit) return;
  const oldest = [...tasks]
    .sort((a, b) => (a.finishedAt || 0) - (b.finishedAt || 0))
    .slice(0, tasks.length - limit);
  await runRequest('tasks', 'readwrite', store => {
    oldest.forEach(task => store.delete(task.id));
    return null;
  });
}

/**
 * Batch summaries, newest first. File details are omitted to keep messages small;
 * use getExportTask(id) to load them.
 */
export async function listExportTasks() {
  const tasks = await runRequest('tasks', 'readonly', store => store.getAll());
  return (Array.isArray(tasks) ? tasks : [])
    .map(({ files, ...summary }) => summary)
    .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
}

/** One batch with its file details, or null when it does not exist. */
export async function getExportTask(id) {
  const task = await runRequest('tasks', 'readonly', store => store.get(id));
  return task || null;
}

function getFileRecord(path) {
  return runRequest('files', 'readonly', store => store.get(path));
}

function getDocRecord(docId, path) {
  return runRequest('docs', 'readonly', store => store.get(docKey(docId, path)));
}

/**
 * Whether a file previously downloaded by this extension to `path`
 * still exists on disk. Relies on chrome.downloads history: if the user
 * cleared download history, the answer is false (the file is treated as missing).
 */
export async function hasExistingDownload(path) {
  let record;
  try {
    record = await getFileRecord(path);
  } catch {
    return false;
  }
  if (!record || typeof record.downloadId !== 'number') return false;
  return new Promise(resolve => {
    chrome.downloads.search({ id: record.downloadId }, items => {
      if (chrome.runtime.lastError) {
        resolve(false);
        return;
      }
      const item = items?.[0];
      resolve(Boolean(item && item.state === 'complete' && item.exists !== false));
    });
  });
}

function toTime(value) {
  if (!value) return NaN;
  const time = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) ? time : NaN;
}

/**
 * Incremental check: a document can be skipped when it was exported to the
 * same path before, has not been modified since, and the file is still on disk.
 */
export async function isDocUnchanged(file, path) {
  if (!file?.id || !path) return false;
  const current = toTime(file.updatedAt);
  if (Number.isNaN(current)) return false;

  let record;
  try {
    record = await getDocRecord(file.id, path);
  } catch {
    return false;
  }
  if (!record) return false;

  const previous = toTime(record.updatedAt);
  if (Number.isNaN(previous) || current > previous) return false;

  return hasExistingDownload(path);
}
