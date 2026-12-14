import { i18n } from './i18n.js';

/**
 * Export history modal: lists finished export batches and shows the file
 * details of one batch. All content is written with textContent.
 */
export function initHistory() {
  const openBtn = document.getElementById('history-btn');
  const modal = document.getElementById('historyModal');
  const closeBtn = document.getElementById('historyModalClose');
  const backBtn = document.getElementById('historyBackBtn');

  openBtn?.addEventListener('click', openHistory);
  closeBtn?.addEventListener('click', closeHistory);
  backBtn?.addEventListener('click', showListView);
  modal?.addEventListener('click', event => {
    if (event.target === modal) closeHistory();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && modal?.classList.contains('is-visible')) closeHistory();
  });
}

function setModalVisible(visible) {
  const modal = document.getElementById('historyModal');
  const mainContainer = document.querySelector('.container');
  if (!modal) return;
  if (visible) {
    modal.removeAttribute('inert');
    modal.classList.add('is-visible');
    document.body.classList.add('modal-open');
    mainContainer?.setAttribute('inert', '');
  } else {
    document.getElementById('historyModalClose')?.blur();
    document.getElementById('history-btn')?.focus();
    mainContainer?.removeAttribute('inert');
    modal.classList.remove('is-visible');
    modal.setAttribute('inert', '');
    document.body.classList.remove('modal-open');
  }
}

async function openHistory() {
  setModalVisible(true);
  showListView();
  await loadList();
}

function closeHistory() {
  setModalVisible(false);
}

function showListView() {
  document.getElementById('historyListView').style.display = '';
  document.getElementById('historyDetailView').style.display = 'none';
}

function showDetailView() {
  document.getElementById('historyListView').style.display = 'none';
  document.getElementById('historyDetailView').style.display = '';
}

async function loadList() {
  const list = document.getElementById('historyList');
  const empty = document.getElementById('historyEmpty');
  list.replaceChildren();
  empty.style.display = 'none';

  let tasks;
  try {
    const response = await chrome.runtime.sendMessage({ action: 'getExportHistory' });
    if (!response?.success) throw new Error(response?.error || 'failed');
    tasks = response.data || [];
  } catch {
    empty.textContent = i18n('historyLoadFailed');
    empty.style.display = '';
    return;
  }

  if (!tasks.length) {
    empty.textContent = i18n('historyEmpty');
    empty.style.display = '';
    return;
  }

  tasks.forEach(task => list.appendChild(buildListItem(task)));
}

function buildListItem(task) {
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'history-item';
  button.addEventListener('click', () => loadDetail(task.id));

  const header = document.createElement('div');
  header.className = 'history-item-header';
  const time = document.createElement('span');
  time.className = 'history-time';
  time.textContent = formatTime(task.finishedAt);
  const mode = document.createElement('span');
  mode.className = 'history-mode';
  mode.textContent = modeLabel(task.mode);
  header.append(time, mode);

  const counts = document.createElement('div');
  counts.className = 'history-counts';
  counts.textContent = countsLabel(task);

  const books = document.createElement('div');
  books.className = 'history-books';
  books.textContent = (task.bookNames || []).join(' · ');

  button.append(header, counts, books);
  item.appendChild(button);
  return item;
}

async function loadDetail(id) {
  const meta = document.getElementById('historyDetailMeta');
  const body = document.getElementById('historyDetailBody');
  body.replaceChildren();

  let task;
  try {
    const response = await chrome.runtime.sendMessage({ action: 'getExportTask', data: { id } });
    if (!response?.success) throw new Error(response?.error || 'failed');
    task = response.data;
  } catch {
    task = null;
  }
  if (!task) {
    meta.textContent = i18n('historyLoadFailed');
    showDetailView();
    return;
  }

  meta.textContent = `${formatTime(task.finishedAt)} · ${modeLabel(task.mode)} · ${countsLabel(task)}`;
  (task.files || []).forEach(file => {
    const row = document.createElement('tr');
    const title = document.createElement('td');
    title.textContent = file.title;
    const status = document.createElement('td');
    status.textContent = statusLabel(file);
    const path = document.createElement('td');
    path.textContent = file.localPath || '-';
    path.title = file.localPath || '';
    row.append(title, status, path);
    body.appendChild(row);
  });
  showDetailView();
}

function formatTime(timestamp) {
  return timestamp ? new Date(timestamp).toLocaleString() : '-';
}

function modeLabel(mode) {
  return mode === 'full' ? i18n('exportModeFull') : i18n('exportModeIncremental');
}

function countsLabel(task) {
  const success = Number(task.success) || 0;
  const skipped = Number(task.skipped) || 0;
  const failed = Number(task.failed) || 0;
  return i18n('historyCounts', [String(success), String(skipped), String(failed)]);
}

function statusLabel(file) {
  if (file.status === 'success') {
    return file.skipped ? i18n('historyStatusSkipped') : i18n('historyStatusSuccess');
  }
  if (file.status === 'failed') return i18n('historyStatusFailed');
  return i18n('historyStatusPending');
}
