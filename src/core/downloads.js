import { exportState } from './state.js';
import { sanitizePathComponent, sanitizePathSegments } from './utils.js';
import { recordDownloadedFile, hasExistingDownload } from './export-history.js';

const pendingDownloadUrlMap = new Map();
const downloadFilenameOverrides = new Map();
const activeDownloadTargets = new Map();
const activeDownloadWaiters = new Map();
let hooksInitialized = false;
const DOWNLOAD_WAIT_TIMEOUT = 5 * 60 * 1000;
const CONFLICT_ACTIONS = new Set(['uniquify', 'overwrite', 'skip']);

/**
 * Conflict strategy chosen in settings: 'uniquify' (keep both), 'overwrite', or 'skip'.
 * chrome.downloads has no native skip, so 'skip' is resolved before downloading
 * (see download()) and falls back to 'uniquify' when an existing file cannot be confirmed.
 */
function getConflictStrategy() {
  const value = exportState.conflictAction;
  return CONFLICT_ACTIONS.has(value) ? value : 'uniquify';
}

function getChromeConflictAction() {
  return getConflictStrategy() === 'overwrite' ? 'overwrite' : 'uniquify';
}

function enqueuePendingDownload(url, filename) {
  const queue = pendingDownloadUrlMap.get(url) || [];
  queue.push(filename);
  pendingDownloadUrlMap.set(url, queue);
}

function consumePendingDownload(url) {
  const queue = pendingDownloadUrlMap.get(url);
  if (!queue?.length) return '';

  const targetPath = queue.shift();
  if (!queue.length) {
    pendingDownloadUrlMap.delete(url);
  } else {
    pendingDownloadUrlMap.set(url, queue);
  }
  return targetPath || '';
}

function handleDownloadCreated(downloadItem) {
  const targetPath = consumePendingDownload(downloadItem.url);
  if (targetPath) {
    downloadFilenameOverrides.set(downloadItem.id, targetPath);
    activeDownloadTargets.set(downloadItem.id, {
      expectedFilename: targetPath,
      sourceUrl: summarizeUrl(downloadItem.url)
    });
  }
}

function handleDownloadFilename(downloadItem, suggest) {
  const targetPath = downloadFilenameOverrides.get(downloadItem.id);
  if (targetPath) {
    downloadFilenameOverrides.delete(downloadItem.id);
    suggest({ filename: targetPath, conflictAction: getChromeConflictAction() });
    return;
  }
  suggest();
}

function handleDownloadChanged(delta) {
  const target = activeDownloadTargets.get(delta.id);
  const waiter = activeDownloadWaiters.get(delta.id);
  if (!target && !waiter) return;

  if (delta.error?.current || delta.state?.current === 'interrupted' || delta.state?.current === 'complete') {
    settleDownloadWaiter(
      delta.id,
      delta.error?.current || delta.state?.current === 'interrupted'
        ? new Error(delta.error?.current || '下载被中断')
        : null
    );
  }
}

export function initDownloadHooks() {
  if (hooksInitialized) return;
  hooksInitialized = true;

  if (chrome?.downloads?.onChanged) {
    chrome.downloads.onChanged.addListener(handleDownloadChanged);
  }
  if (chrome?.downloads?.onCreated) {
    chrome.downloads.onCreated.addListener(handleDownloadCreated);
  }
  if (chrome?.downloads?.onDeterminingFilename) {
    chrome.downloads.onDeterminingFilename.addListener(handleDownloadFilename);
  }
}

/**
 * Save text content to disk via data URL.
 */
export async function saveContentToDisk(content, file, extension, mime) {
  const relativePath = buildRelativeDownloadPath(file, extension);
  const dataUrl = `data:${mime};charset=utf-8,${encodeURIComponent(content)}`;
  await download(dataUrl, relativePath);
  return relativePath;
}

/**
 * Save a Blob to disk via data URL.
 * MV3 service workers do not reliably support object URLs.
 */
export async function saveBlobToDisk(blob, relativePath) {
  const dataUrl = await blobToDataUrl(blob);
  await download(dataUrl, relativePath);
  return relativePath;
}

/**
 * Download a file from URL directly (CDN images, OSS exports, etc.).
 */
export async function downloadUrlToDisk(url, relativePath) {
  await download(url, relativePath);
  return relativePath;
}

async function download(url, filename) {
  const normalizedFilename = normalizeRelativePath(filename);

  if (getConflictStrategy() === 'skip' && await hasExistingDownload(normalizedFilename)) {
    return;
  }

  enqueuePendingDownload(url, normalizedFilename);

  return new Promise((resolve, reject) => {
    let settled = false;
    let downloadId = null;
    const timer = setTimeout(() => {
      if (downloadId !== null) {
        settleDownloadWaiter(downloadId, new Error('下载等待超时'));
      } else if (!settled) {
        settled = true;
        removeQueuedDownload(url, normalizedFilename);
        reject(new Error('下载启动超时'));
      }
    }, DOWNLOAD_WAIT_TIMEOUT);

    const waiter = {
      resolve: () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        recordDownloadedFile(normalizedFilename, downloadId).finally(() => resolve());
      },
      reject: (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    };

    chrome.downloads.download({
      url,
      filename: normalizedFilename,
      saveAs: false,
      conflictAction: getChromeConflictAction()
    }, (id) => {
      if (chrome.runtime.lastError) {
        clearTimeout(timer);
        settled = true;
        removeQueuedDownload(url, normalizedFilename);
        reject(new Error(chrome.runtime.lastError.message));
      } else if (typeof id !== 'number') {
        clearTimeout(timer);
        settled = true;
        removeQueuedDownload(url, normalizedFilename);
        reject(new Error('下载启动失败'));
      } else {
        downloadId = id;
        activeDownloadWaiters.set(id, waiter);
        reconnectDownloadState(id);
      }
    });
  });
}

function settleDownloadWaiter(id, error = null) {
  const waiter = activeDownloadWaiters.get(id);
  if (waiter) {
    if (error) waiter.reject(error);
    else waiter.resolve();
    activeDownloadWaiters.delete(id);
  }
  activeDownloadTargets.delete(id);
  downloadFilenameOverrides.delete(id);
}

function reconnectDownloadState(id) {
  chrome.downloads.search({ id }, (items) => {
    if (chrome.runtime.lastError) {
      settleDownloadWaiter(id, new Error(chrome.runtime.lastError.message));
      return;
    }
    const item = items?.[0];
    if (!item) return;
    if (item.error || item.state === 'interrupted') {
      settleDownloadWaiter(id, new Error(item.error || '下载被中断'));
    } else if (item.state === 'complete') {
      settleDownloadWaiter(id);
    }
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Blob 转 DataURL 失败'));
    reader.readAsDataURL(blob);
  });
}

function buildRelativeDownloadPath(file, extension) {
  const segments = [];
  const baseName = `${sanitizePathComponent(file?.title) || '未命名文档'}.${extension}`;

  if (exportState.subfolder) {
    segments.push(...sanitizePathSegments(exportState.subfolder));
  }
  if (file?.bookName) {
    segments.push(...sanitizePathSegments(file.bookName));
  }
  if (file?.folderPath) {
    segments.push(...sanitizePathSegments(file.folderPath));
  }

  segments.push(baseName);
  return segments.filter(Boolean).join('/');
}

export function normalizeDownloadPath(path = '') {
  return normalizeRelativePath(path);
}

function normalizeRelativePath(path = '') {
  return sanitizePathSegments(path).join('/');
}

function removeQueuedDownload(url, filename) {
  const queue = pendingDownloadUrlMap.get(url);
  if (!queue?.length) return;

  const index = queue.indexOf(filename);
  if (index >= 0) queue.splice(index, 1);

  if (!queue.length) pendingDownloadUrlMap.delete(url);
  else pendingDownloadUrlMap.set(url, queue);
}

function summarizeUrl(url = '') {
  if (url.startsWith('data:')) return 'data:...';
  return url.length > 120 ? `${url.slice(0, 117)}...` : url;
}
