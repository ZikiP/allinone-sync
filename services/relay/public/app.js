const $ = (selector, root = document) => root.querySelector(selector);

const els = {
  connLine: $('#connLine'),
  livePill: $('#livePill'),
  refreshBtn: $('#refreshBtn'),
  logoutBtn: $('#logoutBtn'),
  ttlLabel: $('#ttlLabel'),
  maxFileLabel: $('#maxFileLabel'),
  textInput: $('#textInput'),
  textHint: $('#textHint'),
  sendTextBtn: $('#sendTextBtn'),
  dropzone: $('#dropzone'),
  fileInput: $('#fileInput'),
  uploads: $('#uploads'),
  dropNote: $('#dropNote'),
  itemCount: $('#itemCount'),
  clearAllBtn: $('#clearAllBtn'),
  emptyState: $('#emptyState'),
  textList: $('#textList'),
  textCount: $('#textCount'),
  textCards: $('#textCards'),
  fileList: $('#fileList'),
  fileCount: $('#fileCount'),
  fileCards: $('#fileCards'),
  authDialog: $('#authDialog'),
  authForm: $('#authForm'),
  tokenInput: $('#tokenInput'),
  authError: $('#authError'),
  toasts: $('#toasts'),
};

const state = {
  texts: [],
  files: [],
  authRequired: false,
  ttlHours: 72,
  maxFileBytes: 200 * 1024 * 1024,
  maxTextBytes: 512 * 1024,
  now: Date.now(),
};

let authenticated = false;
let eventSource = null;
let refreshing = false;
let queuedRefresh = false;
let uploadQueue = [];
let pumping = false;
const hiddenTextIds = new Set();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

function toast(message, isError = false) {
  while (els.toasts.children.length >= 4) els.toasts.firstElementChild.remove();
  const node = el('div', 'toast' + (isError ? ' err' : ''), message);
  els.toasts.append(node);
  setTimeout(() => node.remove(), 4200);
}

function updateConnLine(label) {
  els.connLine.textContent = `${label} · ${new Date().toLocaleTimeString()}`;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function formatTtl(hours) {
  const n = Number(hours) || 0;
  if (n >= 24 && Math.abs(n % 24) < 0.001) return `${Math.round(n / 24)} 天`;
  if (n >= 1) return `${n % 1 === 0 ? n : n.toFixed(1)} 小时`;
  return `${Math.max(1, Math.round(n * 60))} 分钟`;
}

function formatTime(ts) {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  if (sameDay) return clock;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatRemaining(expiresAt) {
  const ms = Number(expiresAt) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return '已过期';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${Math.max(1, seconds)} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.round(hours / 24)} 天`;
}

function remainingSoon(expiresAt) {
  return Number(expiresAt) - Date.now() <= 60 * 60 * 1000;
}

function extOf(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const index = base.lastIndexOf('.');
  const ext = index > 0 ? base.slice(index + 1) : '';
  return (ext && ext.length <= 5 ? ext : 'FILE').toUpperCase();
}

function openAuth(message = '') {
  els.authError.textContent = message;
  els.authError.hidden = !message;
  els.tokenInput.value = '';
  if (!els.authDialog.open) els.authDialog.showModal();
  requestAnimationFrame(() => els.tokenInput.focus());
}

function showAuthError(message) {
  els.authError.textContent = message;
  els.authError.hidden = !message;
}

async function authWithToken(token) {
  const response = await fetch('./api/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
    cache: 'no-store',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || '令牌不正确');
  return data;
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  const response = await fetch(path, { ...options, headers, cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    authenticated = false;
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    els.livePill.hidden = true;
    updateConnLine('等待令牌');
    openAuth('令牌无效或尚未登录，请输入访问令牌。');
    throw Object.assign(new Error('unauthorized'), { unauthorized: true });
  }
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function renderTextCard(item, index) {
  const article = el('article', 'ticket text-ticket');
  const head = el('header', 'ticket-head');

  const meta = el('div', 'ticket-meta');
  meta.append(
    el('span', 'kind-badge', 'TEXT'),
    el('span', null, `#${pad(index + 1)}`),
    el('span', null, formatTime(item.createdAt)),
  );

  const actions = el('div', 'ticket-actions');
  const copyBtn = el('button', 'btn small', '复制');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', () => copyText(item.content));

  const masked = hiddenTextIds.has(item.id);
  const hideBtn = el('button', 'btn small', masked ? '显示' : '隐藏');
  hideBtn.type = 'button';
  hideBtn.addEventListener('click', () => {
    if (hiddenTextIds.has(item.id)) hiddenTextIds.delete(item.id);
    else hiddenTextIds.add(item.id);
    render();
  });

  const deleteBtn = el('button', 'btn small danger-text', '删除');
  deleteBtn.type = 'button';
  deleteBtn.addEventListener('click', () => deleteItem('text', item));

  actions.append(copyBtn, hideBtn, deleteBtn);
  head.append(meta, actions);

  const body = el('pre', 'text-body' + (masked ? ' masked' : ''));
  body.textContent = item.content;

  const foot = el('footer', 'ticket-foot');
  foot.append(
    el('span', null, `${item.content.length} 字符 · ${formatBytes(item.size)}`),
    el('span', remainingSoon(item.expiresAt) ? 'soon' : null, `剩余 ${formatRemaining(item.expiresAt)}`),
  );

  article.append(head, body, foot);
  return article;
}

function renderFileCard(item, index) {
  const article = el('article', 'ticket file-ticket');
  const ext = el('span', 'file-ext', extOf(item.name));

  const main = el('div', 'file-main');
  const name = el('div', 'file-name', item.name);
  name.title = item.name;
  const meta = el('div', 'file-meta');
  const parts = [
    `#${pad(index + 1)}`,
    formatBytes(item.size),
    formatTime(item.createdAt),
    `剩余 ${formatRemaining(item.expiresAt)}`,
  ];
  if (item.sha256) parts.push(`SHA ${item.sha256.slice(0, 8)}`);
  meta.textContent = parts.join(' · ');
  meta.title = item.sha256 ? `SHA-256: ${item.sha256}` : item.name;
  main.append(name, meta);

  const actions = el('div', 'file-actions ticket-actions');
  const download = el('a', 'btn small primary', '下载');
  download.href = `./api/files/${encodeURIComponent(item.id)}/download`;
  download.download = item.name;

  const deleteBtn = el('button', 'btn small danger-text', '删除');
  deleteBtn.type = 'button';
  deleteBtn.addEventListener('click', () => deleteItem('file', item));

  actions.append(download, deleteBtn);
  article.append(ext, main, actions);
  return article;
}

function render() {
  els.ttlLabel.textContent = formatTtl(state.ttlHours);
  els.maxFileLabel.textContent = formatBytes(state.maxFileBytes);
  els.dropNote.textContent = `单个文件上限 ${formatBytes(state.maxFileBytes)} · 完成后出现在右侧清单`;
  els.logoutBtn.hidden = !state.authRequired;
  els.itemCount.textContent = state.texts.length + state.files.length;
  els.textCount.textContent = state.texts.length;
  els.fileCount.textContent = state.files.length;

  const hasItems = state.texts.length + state.files.length > 0;
  els.emptyState.hidden = hasItems;
  els.textList.hidden = state.texts.length === 0;
  els.fileList.hidden = state.files.length === 0;
  els.clearAllBtn.disabled = !hasItems;

  els.textCards.replaceChildren(...state.texts.map(renderTextCard));
  els.fileCards.replaceChildren(...state.files.map(renderFileCard));
}

async function loadItems({ silent = false } = {}) {
  if (refreshing) {
    queuedRefresh = true;
    return false;
  }
  refreshing = true;
  try {
    const data = await api('./api/items');
    state.texts = Array.isArray(data.texts) ? data.texts : [];
    state.files = Array.isArray(data.files) ? data.files : [];
    state.authRequired = data.authRequired === true;
    state.ttlHours = Number(data.ttlHours) || state.ttlHours;
    state.maxFileBytes = Number(data.maxFileBytes) || state.maxFileBytes;
    state.maxTextBytes = Number(data.maxTextBytes) || state.maxTextBytes;
    state.now = Number(data.now) || Date.now();
    authenticated = true;
    render();
    updateConnLine('已连接');
    return true;
  } catch (error) {
    if (!error.unauthorized && !silent) toast(`刷新失败：${error.message}`, true);
    if (!error.unauthorized) updateConnLine('连接失败');
    return false;
  } finally {
    refreshing = false;
    if (queuedRefresh) {
      queuedRefresh = false;
      void loadItems({ silent: true });
    }
  }
}

async function deleteItem(kind, item) {
  const label = kind === 'text' ? '这段文本' : `文件「${item.name}」`;
  if (!window.confirm(`删除${label}？`)) return;
  try {
    await api(`./api/${kind === 'text' ? 'texts' : 'files'}/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    hiddenTextIds.delete(item.id);
    if (kind === 'text') state.texts = state.texts.filter((entry) => entry.id !== item.id);
    else state.files = state.files.filter((entry) => entry.id !== item.id);
    render();
    toast('已删除');
    void loadItems({ silent: true });
  } catch (error) {
    if (!error.unauthorized) toast(`删除失败：${error.message}`, true);
  }
}

function fallbackCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.className = 'copy-proxy';
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } finally {
    area.remove();
  }
  if (!ok) throw new Error('copy failed');
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      fallbackCopy(text);
    }
    toast('已复制到剪贴板');
  } catch {
    try {
      fallbackCopy(text);
      toast('已复制到剪贴板');
    } catch {
      toast('复制失败，请手动选择文本', true);
    }
  }
}

function updateTextHint() {
  const value = els.textInput.value;
  els.textHint.textContent = `${value.length} 字符`;
}

async function sendText() {
  const content = els.textInput.value;
  if (!content.length) {
    toast('先输入要发送的文本或密钥', true);
    els.textInput.focus();
    return;
  }
  if (new Blob([content]).size > state.maxTextBytes) {
    toast(`文本不能超过 ${Math.round(state.maxTextBytes / 1024)} KB`, true);
    return;
  }
  els.sendTextBtn.disabled = true;
  els.sendTextBtn.textContent = '发送中…';
  try {
    await api('./api/texts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    els.textInput.value = '';
    updateTextHint();
    await loadItems({ silent: true });
    toast('已发送，另一台设备可立即取走');
  } catch (error) {
    if (!error.unauthorized) toast(`发送失败：${error.message}`, true);
  } finally {
    els.sendTextBtn.disabled = false;
    els.sendTextBtn.textContent = '发送文本';
  }
}

function createUploadRow(file) {
  els.uploads.hidden = false;
  const row = el('div', 'upload-row');
  const top = el('div', 'upload-top');
  const name = el('span', 'upload-name', file.name || '未命名文件');
  name.title = file.name || '';
  const status = el('span', 'upload-status', '等待中');
  top.append(name, status);
  const bar = document.createElement('progress');
  bar.max = 100;
  bar.value = 0;
  row.append(top, bar);
  els.uploads.append(row);
  return { row, status, bar };
}

function uploadOne(task) {
  return new Promise((resolve) => {
    const { file, view } = task;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `./api/files?name=${encodeURIComponent(file.name || `file-${Date.now()}`)}`);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    let settled = false;

    const finish = (ok, message) => {
      if (settled) return;
      settled = true;
      view.row.classList.add(ok ? 'done' : 'failed');
      view.status.textContent = message;
      if (ok) view.bar.value = 100;
      setTimeout(() => {
        view.row.remove();
        if (!els.uploads.children.length) els.uploads.hidden = true;
      }, ok ? 2200 : 5200);
      resolve();
    };

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      const percent = Math.min(99, Math.round((event.loaded / event.total) * 100));
      view.bar.value = percent;
      view.status.textContent = `上传中 ${percent}%`;
    };

    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        finish(true, '已完成');
        toast(`已上传：${file.name}`);
      } else if (xhr.status === 401) {
        finish(false, '未授权');
        uploadQueue = [];
        openAuth('令牌无效，请重新输入。');
      } else {
        const message = data.error || `HTTP ${xhr.status}`;
        finish(false, message);
        toast(`上传失败：${message}`, true);
      }
    };
    xhr.onerror = () => {
      finish(false, '网络错误');
      toast(`上传失败：${file.name} 网络错误`, true);
    };
    xhr.onabort = () => finish(false, '已取消');
    xhr.send(file);
  });
}

async function pumpUploads() {
  pumping = true;
  try {
    while (uploadQueue.length) {
      const task = uploadQueue.shift();
      await uploadOne(task);
    }
  } finally {
    pumping = false;
    if (authenticated) await loadItems({ silent: true });
  }
}

function enqueueFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  for (const file of files) {
    if (file.size > state.maxFileBytes) {
      toast(`${file.name} 超过单文件上限 ${formatBytes(state.maxFileBytes)}`, true);
      continue;
    }
    uploadQueue.push({ file, view: createUploadRow(file) });
  }
  if (uploadQueue.length && !pumping) void pumpUploads();
}

function connectEvents() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  if (!authenticated) return;
  try {
    eventSource = new EventSource('./api/events');
    eventSource.addEventListener('open', () => {
      els.livePill.hidden = false;
    });
    eventSource.addEventListener('change', () => {
      void loadItems({ silent: true });
    });
    eventSource.addEventListener('error', () => {
      els.livePill.hidden = true;
    });
  } catch {
    els.livePill.hidden = true;
  }
}

async function clearAll() {
  const total = state.texts.length + state.files.length;
  if (!total) return;
  if (!window.confirm(`确定清空全部 ${total} 条中转内容？此操作不可恢复。`)) return;
  try {
    await api('./api/items', { method: 'DELETE' });
    hiddenTextIds.clear();
    state.texts = [];
    state.files = [];
    render();
    toast('已清空');
    void loadItems({ silent: true });
  } catch (error) {
    if (!error.unauthorized) toast(`清空失败：${error.message}`, true);
  }
}

/* ---------- events ---------- */

els.textInput.addEventListener('input', updateTextHint);
els.textInput.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    void sendText();
  }
});
els.sendTextBtn.addEventListener('click', () => void sendText());

els.dropzone.addEventListener('click', () => els.fileInput.click());
els.dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    els.fileInput.click();
  }
});
els.fileInput.addEventListener('change', () => {
  enqueueFiles(els.fileInput.files);
  els.fileInput.value = '';
});
els.dropzone.addEventListener('dragover', (event) => {
  event.preventDefault();
  els.dropzone.classList.add('drag');
});
els.dropzone.addEventListener('dragleave', () => els.dropzone.classList.remove('drag'));
els.dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  event.stopPropagation();
  els.dropzone.classList.remove('drag');
  enqueueFiles(event.dataTransfer?.files);
});
window.addEventListener('dragover', (event) => {
  if (event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files')) event.preventDefault();
});
window.addEventListener('drop', (event) => {
  if (event.dataTransfer?.files?.length) {
    event.preventDefault();
    if (!els.dropzone.contains(event.target)) enqueueFiles(event.dataTransfer.files);
  }
});
document.addEventListener('paste', (event) => {
  const files = event.clipboardData?.files;
  if (files && files.length) {
    event.preventDefault();
    enqueueFiles(files);
  }
});

els.clearAllBtn.addEventListener('click', () => void clearAll());
els.refreshBtn.addEventListener('click', async () => {
  if (!authenticated) {
    openAuth('');
    return;
  }
  const ok = await loadItems();
  if (ok) toast('已刷新');
});

els.logoutBtn.addEventListener('click', async () => {
  try {
    await fetch('./api/auth/logout', { method: 'POST', cache: 'no-store' });
  } catch {
    /* ignore */
  }
  authenticated = false;
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  els.livePill.hidden = true;
  state.texts = [];
  state.files = [];
  render();
  openAuth('已退出当前令牌，请输入访问令牌。');
});

els.authForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = els.tokenInput.value.trim();
  if (!token) {
    showAuthError('请输入访问令牌');
    return;
  }
  const button = els.authForm.querySelector('button[type="submit"]');
  if (button) button.disabled = true;
  try {
    await authWithToken(token);
    authenticated = true;
    showAuthError('');
    els.tokenInput.value = '';
    els.authDialog.close();
    await loadItems();
    connectEvents();
    toast('已连接');
  } catch (error) {
    showAuthError(error.message || '令牌不正确');
  } finally {
    if (button) button.disabled = false;
  }
});

els.authDialog.addEventListener('cancel', (event) => {
  if (!authenticated) event.preventDefault();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && authenticated && !els.authDialog.open) void loadItems({ silent: true });
});

setInterval(() => {
  if (document.hidden || els.authDialog.open) return;
  if (authenticated) void loadItems({ silent: true });
}, 30000);

// 访问 /relay（无末尾斜杠）时补成规范路径；<base> 已保证资源加载不受影响
(function normalizePath() {
  const baseEl = document.querySelector('base');
  if (!baseEl) return;
  try {
    const basePath = new URL(baseEl.href).pathname;
    if (location.pathname + '/' === basePath) {
      history.replaceState(null, '', basePath + location.search + location.hash);
    }
  } catch {
    /* ignore */
  }
})();

async function boot() {
  const params = new URLSearchParams(location.search);
  const seed = params.get('token');
  let seedFailed = false;
  if (seed) {
    try {
      await authWithToken(seed);
      authenticated = true;
      params.delete('token');
      const query = params.toString();
      history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
    } catch {
      seedFailed = true;
      openAuth('链接中的令牌无效，请手动输入。');
    }
  }
  if (!seedFailed) {
    const ok = await loadItems({ silent: true });
    if (ok || authenticated) {
      authenticated = true;
      connectEvents();
    } else if (!els.authDialog.open) {
      openAuth('首次使用，请输入访问令牌。');
    }
  }
}

void boot();
