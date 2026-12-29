const $ = (selector, root = document) => root.querySelector(selector);

const els = {
  statusLine: $('#statusLine'),
  onlineBadge: $('#onlineBadge'),
  summary: $('#summary'),
  backupBar: $('#backupBar'),
  backupDot: $('#backupDot'),
  backupInfo: $('#backupInfo'),
  backupPath: $('#backupPath'),
  backupBtn: $('#backupBtn'),
  banner: $('#banner'),
  cards: $('#cards'),
  emptyHint: $('#emptyHint'),
  refresh: $('#refreshBtn'),
  tokenBtn: $('#tokenBtn'),
  platformLogBtn: $('#platformLogBtn'),
  logDialog: $('#logDialog'),
  logTitle: $('#logTitle'),
  logFile: $('#logFile'),
  logService: $('#logService'),
  logLines: $('#logLines'),
  logView: $('#logView'),
  logRefresh: $('#logRefresh'),
  logClose: $('#logClose'),
  tokenDialog: $('#tokenDialog'),
  tokenForm: $('#tokenForm'),
  tokenInput: $('#tokenInput'),
  tokenError: $('#tokenError'),
  toasts: $('#toasts'),
};

let currentLog = null;
let busy = false;
let backupBusy = false;
let lastOverview = null;
let logTimer = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function toast(message, isError = false) {
  while (els.toasts.children.length >= 4) els.toasts.firstElementChild.remove();
  const node = el('div', 'toast' + (isError ? ' err' : ''), message);
  els.toasts.append(node);
  setTimeout(() => node.remove(), 4200);
}

function openTokenDialog(message = '') {
  els.tokenError.textContent = message;
  els.tokenError.hidden = !message;
  els.tokenInput.value = '';
  if (!els.tokenDialog.open) els.tokenDialog.showModal();
  requestAnimationFrame(() => els.tokenInput.focus());
}

async function api(path, options = {}) {
  const token = localStorage.getItem('allinone.token') || '';
  const headers = { ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(path, { ...options, headers, cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    openTokenDialog('令牌无效或已更换，请重新输入。');
    throw new Error('unauthorized');
  }
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function formatDuration(seconds) {
  if (seconds == null) return '—';
  if (seconds < 60) return `${seconds}s`;
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m ${seconds % 60}s`;
}

function formatTime(ts) {
  if (!ts) return '—';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatSize(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function statusInfo(service) {
  if (service.health && service.health.ok) return { text: '在线', dot: 'on', cls: 'on' };
  if (service.running) {
    if (service.status === 'unhealthy') return { text: '健康异常', dot: 'warn', cls: 'warn' };
    return { text: '启动中', dot: 'warn', cls: 'warn' };
  }
  if (service.status === 'crashed' || service.status === 'failed' || service.status === 'error') {
    return { text: '异常退出', dot: 'err', cls: 'err' };
  }
  return { text: '已停止', dot: '', cls: '' };
}

function kindLabel(kind) {
  return { favour: '收藏同步', zeno: '漫画同步', exam: '复习同步', relay: '中转站' }[kind] || kind || 'sync';
}

function statTiles(service) {
  const stats = service.stats || {};
  if (service.kind === 'favour') {
    return [
      ['收藏条目', stats.items ?? '—'],
      ['快照修订', stats.revision ?? '—'],
      ['服务端修订', stats.serverRevision ?? '—'],
      ['最近同步', formatTime(stats.syncedAt || stats.updatedAt)],
    ];
  }
  if (service.kind === 'zeno') {
    return [
      ['书架', stats.shelf ?? '—'],
      ['阅读进度', stats.positions ?? '—'],
      ['书签', stats.bookmarks ?? '—'],
      ['插件', stats.plugins ?? '—'],
      ['数据序号', stats.seq ?? '—'],
    ];
  }
  if (service.kind === 'exam') {
    return [
      ['进度同步', stats.hasProgress ? '已同步' : '暂无'],
      ['进度字段', stats.stateKeys ?? 0],
      ['更新时间', formatTime(stats.updatedAt)],
    ];
  }
  if (service.kind === 'relay') {
    return [
      ['文本', stats.texts ?? 0],
      ['文件', stats.files ?? 0],
      ['占用', formatBytes(stats.bytes)],
      ['最近投递', formatTime(stats.updatedAt)],
    ];
  }
  return [['状态', service.health && service.health.ok ? 'OK' : '—']];
}

function metaRow(label, value) {
  const row = el('div');
  row.append(el('span', null, label), el('b', null, value));
  return row;
}

function makeButton(label, className, onClick) {
  const btn = el('button', 'btn' + (className ? ' ' + className : ''), label);
  btn.type = 'button';
  btn.addEventListener('click', onClick);
  return btn;
}

async function act(service, action) {
  if (action === 'stop' && !window.confirm(`停止 ${service.name}？依赖它的设备将无法同步。`)) return;
  if (action === 'restart' && !window.confirm(`重启 ${service.name}？`)) return;
  if (busy) return;
  busy = true;
  toast(`${service.name}：正在执行 ${action}…`);
  try {
    await api(`./api/services/${encodeURIComponent(service.id)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    toast(`${service.name}：${action} 完成`);
  } catch (error) {
    toast(`${service.name}：${error.message}`, true);
  } finally {
    busy = false;
    await loadState(true);
  }
}

function renderSummary(data) {
  const s = data.summary || {};
  els.summary.hidden = false;
  els.summary.replaceChildren(
    makeTile('服务总数', s.total ?? 0),
    makeTile('在线', s.online ?? 0, (s.online ?? 0) > 0 ? 'ok' : ''),
    makeTile('进程运行', s.running ?? 0),
    makeTile('异常 / 停止', (s.crashed ?? 0) + (s.unhealthy ?? 0) + (s.stopped ?? 0), (s.crashed ?? 0) + (s.unhealthy ?? 0) > 0 ? 'danger' : ''),
    makeTile('平台运行时长', formatDuration(data.platform?.uptimeSeconds)),
  );
}

function makeTile(label, value, cls = '') {
  const tile = el('div', 'tile' + (cls ? ' ' + cls : ''));
  tile.append(el('div', 'label', label), el('div', 'value', value));
  return tile;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function renderBackup(data) {
  const backup = data.backup;
  if (!backup || !backup.config) {
    els.backupBar.hidden = true;
    return;
  }
  els.backupBar.hidden = false;
  const state = backup.state;
  const running = Boolean(backup.running) || backupBusy;
  els.backupBtn.disabled = running;
  els.backupBtn.textContent = running ? '备份中…' : '立即备份';
  els.backupPath.textContent = backup.config.oneDriveDir ? `OneDrive: ${backup.config.oneDriveDir}` : '未配置 OneDrive，仅本地';
  els.backupPath.title = els.backupPath.textContent;

  if (running && !state) {
    els.backupDot.className = 'dot warn';
    els.backupInfo.textContent = '正在生成备份快照…';
    return;
  }
  if (!state) {
    els.backupDot.className = 'dot';
    els.backupInfo.textContent = `尚未备份 · 计划每天 ${backup.config.scheduleTime}`;
    return;
  }
  const at = state.lastRun ? formatTime(Date.parse(state.lastRun)) : '—';
  if (state.ok) {
    els.backupDot.className = backup.stale ? 'dot warn' : 'dot on';
    const where = state.oneDriveSnapshot ? '已同步 OneDrive' : '仅本地快照';
    const staleNote = backup.stale ? ' · 已超过 36 小时未备份' : '';
    els.backupInfo.textContent = `上次备份 ${at} · ${formatBytes(state.bytes)} · ${state.files} 个文件 · ${where} · 快照 ${state.snapshot}${staleNote}`;
    els.backupInfo.title = state.oneDriveSnapshot || state.snapshotDir || '';
  } else {
    els.backupDot.className = 'dot err';
    els.backupInfo.textContent = `上次备份失败 ${at} · ${state.error || '未知错误'}`;
    els.backupInfo.title = state.error || '';
  }
}

async function runBackupNow() {
  if (backupBusy) return;
  backupBusy = true;
  els.backupBtn.disabled = true;
  els.backupBtn.textContent = '备份中…';
  toast('正在生成备份快照…');
  try {
    const data = await api('./api/backup', { method: 'POST' });
    toast(data.ok ? '备份完成' : `备份失败（退出码 ${data.code}）`, !data.ok);
  } catch (error) {
    toast(`备份失败：${error.message}`, true);
  } finally {
    backupBusy = false;
    await loadState(true);
  }
}

function renderCard(service) {
  const card = el('article', 'card');
  const state = statusInfo(service);

  const top = el('div', 'card-top');
  const title = el('div', 'card-title');
  const heading = el('h2');
  heading.append(el('span', 'dot ' + state.dot), document.createTextNode(service.name), el('span', 'kind-tag', kindLabel(service.kind)));
  title.append(heading, el('p', null, service.description || ''));
  top.append(title, el('span', 'state ' + state.cls, state.text));
  card.append(top);

  const stats = el('div', 'stats');
  for (const [k, v] of statTiles(service)) {
    const item = el('div', 'stat');
    item.append(el('div', 'k', k), el('div', 'v', v));
    stats.append(item);
  }
  card.append(stats);

  const health = service.health;
  const meta = el('div', 'meta');
  meta.append(
    metaRow('端口', service.port),
    metaRow('PID', service.pid || '—'),
    metaRow('运行时长', formatDuration(service.uptimeSeconds)),
    metaRow('健康检查', health ? (health.ok ? `OK ${health.ms}ms` : health.status ? `HTTP ${health.status}` : '不可达') : '—'),
    metaRow('重启次数', service.restarts ?? 0),
    metaRow('日志', service.log && service.log.exists ? `${formatSize(service.log.size)} · ${formatTime(service.log.mtime)}` : '无'),
  );
  if (service.error) meta.append(metaRow('错误', service.error));
  card.append(meta);

  const controls = el('div', 'controls');
  if (service.running) {
    controls.append(
      makeButton('重启', '', () => act(service, 'restart')),
      makeButton('停止', 'danger', () => act(service, 'stop')),
    );
  } else {
    controls.append(makeButton('启动', 'primary', () => act(service, 'start')));
  }
  controls.append(makeButton('日志', '', () => showLogs(service.id)));
  if (service.url) {
    const link = el('a', 'url-link', '打开');
    link.href = service.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    controls.append(link);
  }
  card.append(controls);
  return card;
}

async function loadState(silent = false) {
  try {
    const data = await api('./api/overview');
    lastOverview = data;
    els.cards.replaceChildren(...data.services.map(renderCard));
    els.emptyHint.hidden = data.services.length > 0;
    renderSummary(data);
    renderBackup(data);
    const online = data.summary?.online ?? 0;
    const total = data.summary?.total ?? 0;
    els.onlineBadge.hidden = false;
    els.onlineBadge.textContent = `${online}/${total} 在线`;
    els.onlineBadge.className = 'badge ' + (online === total && total > 0 ? 'ok' : online > 0 ? 'warn' : '');
    els.statusLine.textContent = `上次刷新 ${new Date().toLocaleTimeString()} · v${data.platform?.version || ''}`;
    const abnormal = (data.summary?.crashed ?? 0) + (data.summary?.unhealthy ?? 0);
    els.banner.hidden = abnormal === 0;
    els.banner.textContent = abnormal > 0 ? `有 ${abnormal} 个服务异常，请查看对应日志。` : '';
    syncLogOptions(data.services);
  } catch (error) {
    if (silent) return;
    if (error.message !== 'unauthorized') {
      els.statusLine.textContent = `连接失败：${error.message}`;
      toast(error.message, true);
    }
  }
}

function syncLogOptions(services) {
  const wanted = [
    { id: 'platform', name: '平台日志' },
    ...services.map((s) => ({ id: s.id, name: s.name })),
  ];
  const current = els.logService.value;
  const signature = wanted.map((w) => w.id).join('|');
  if (els.logService.dataset.signature === signature) return;
  els.logService.dataset.signature = signature;
  els.logService.replaceChildren(
    ...wanted.map((w) => {
      const opt = el('option', null, w.name);
      opt.value = w.id;
      return opt;
    }),
  );
  if (current && wanted.some((w) => w.id === current)) els.logService.value = current;
}

async function showLogs(serviceId) {
  currentLog = serviceId || 'platform';
  els.logService.value = currentLog;
  els.logTitle.textContent = '日志';
  els.logFile.textContent = '';
  els.logView.textContent = '加载中…';
  if (!els.logDialog.open) els.logDialog.showModal();
  await refreshLogs();
  clearInterval(logTimer);
  logTimer = setInterval(() => {
    if (els.logDialog.open) refreshLogs(true);
  }, 4000);
}

async function refreshLogs(silent = false) {
  const serviceId = els.logService.value || currentLog || 'platform';
  currentLog = serviceId;
  const lines = els.logLines.value || '500';
  if (!silent) els.logView.textContent = '加载中…';
  try {
    const data = await api(`./api/logs?service=${encodeURIComponent(serviceId)}&lines=${encodeURIComponent(lines)}`);
    els.logFile.textContent = data.file || '';
    els.logTitle.textContent = serviceId === 'platform' ? '平台日志' : `${serviceId} 日志`;
    els.logView.textContent = data.lines && data.lines.length ? data.lines.join('\n') : '（日志为空）';
    els.logView.scrollTop = els.logView.scrollHeight;
  } catch (error) {
    els.logView.textContent = `读取日志失败：${error.message}`;
  }
}

/* ---------- events ---------- */

els.refresh.addEventListener('click', () => loadState());
els.tokenBtn.addEventListener('click', () => openTokenDialog(''));
els.platformLogBtn.addEventListener('click', () => showLogs('platform'));
els.backupBtn.addEventListener('click', runBackupNow);

els.tokenForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const token = els.tokenInput.value.trim();
  if (!token) {
    els.tokenError.textContent = '请输入访问令牌';
    els.tokenError.hidden = false;
    return;
  }
  localStorage.setItem('allinone.token', token);
  els.tokenDialog.close();
  loadState();
});

els.logService.addEventListener('change', () => {
  currentLog = els.logService.value;
  refreshLogs();
});
els.logLines.addEventListener('change', () => refreshLogs());
els.logRefresh.addEventListener('click', () => refreshLogs());
els.logClose.addEventListener('click', () => {
  clearInterval(logTimer);
  els.logDialog.close();
});
els.logDialog.addEventListener('close', () => clearInterval(logTimer));

setInterval(() => {
  if (document.hidden) return;
  if (els.logDialog.open || els.tokenDialog.open) return;
  loadState(true);
}, 5000);

if (!localStorage.getItem('allinone.token')) {
  openTokenDialog('首次使用，请输入 data/token.txt 里的访问令牌。');
} else {
  loadState();
}
