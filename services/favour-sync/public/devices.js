import { initTheme } from './theme.js';

const $ = (selector) => document.querySelector(selector);

const state = {
  profiles: [],
  deleted: [],
  storage: null,
  clean: false,
  details: new Map(),
  pendingDelete: new Set(),
  renameTarget: '',
  copySource: '',
};

function token() {
  return localStorage.getItem('favour.token') || '';
}

function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.hidden = false;
  requestAnimationFrame(() => node.classList.add('is-visible'));
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    node.classList.remove('is-visible');
    setTimeout(() => {
      node.hidden = true;
    }, 220);
  }, 2400);
}

function openTokenDialog(message = '') {
  const error = $('#tokenError');
  error.textContent = message;
  error.hidden = !message;
  const dialog = $('#tokenDialog');
  if (!dialog.open) dialog.showModal();
  requestAnimationFrame(() => $('#tokenInput').focus());
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token()}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  if (response.status === 401) {
    openTokenDialog('令牌无效或已过期');
    throw new Error('令牌无效');
  }
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return data;
}

function fmtBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function timeAgo(timestamp) {
  const ms = Number(timestamp) || 0;
  if (!ms) return '从未';
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const date = new Date(ms);
  return `${date.getMonth() + 1}-${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

async function load() {
  if (!token()) {
    openTokenDialog();
    $('#statusLine').textContent = '需要令牌';
    return;
  }
  try {
    const [storage, list, privacy] = await Promise.all([
      api('./api/storage'),
      api('./api/profiles'),
      api('./api/privacy').catch(() => null),
    ]);
    state.storage = storage;
    state.profiles = list?.profiles || [];
    state.deleted = list?.deleted || [];
    state.clean = privacy?.cleanMode === true;
    $('#statusLine').textContent = state.clean
      ? '干净模式 · 设备管理已暂停（关闭后恢复）'
      : `${state.profiles.length} 台设备`;
    render();
  } catch (error) {
    $('#statusLine').textContent = error.message || '读取失败';
  }
}

function render() {
  $('#profilesDir').textContent = state.storage?.profilesDir || '—';
  $('#deviceCount').textContent = state.profiles.length ? `${state.profiles.length}` : '';
  const list = $('#deviceList');
  list.textContent = '';
  $('#deviceEmpty').hidden = state.profiles.length > 0;
  for (const profile of state.profiles) {
    list.appendChild(deviceCard(profile));
  }
  $('#deletedCard').hidden = state.deleted.length === 0;
  const deletedList = $('#deletedList');
  deletedList.textContent = '';
  for (const entry of state.deleted) {
    deletedList.appendChild(deletedCard(entry));
  }
}

function deletedCard(entry) {
  const card = el('article', 'device');
  const head = el('div', 'device-head');
  const info = el('div', 'device-info');
  info.appendChild(el('div', 'device-name', entry.deviceId.slice(0, 10)));
  info.appendChild(el('div', 'device-meta', `删除于 ${timeAgo(entry.deletedAt)}`));
  head.appendChild(info);

  const actions = el('div', 'device-actions');
  const revive = el('button', 'btn btn-sm', '恢复');
  revive.type = 'button';
  revive.addEventListener('click', async () => {
    revive.disabled = true;
    try {
      await api(`./api/profiles/${entry.deviceId}/revive`, { method: 'POST' });
      toast('已恢复，设备下次同步时会重新出现');
      await load();
    } catch (error) {
      toast(error.message || '恢复失败');
      revive.disabled = false;
    }
  });
  actions.appendChild(revive);
  head.appendChild(actions);
  card.appendChild(head);
  return card;
}

function deviceCard(profile) {
  const card = el('article', 'device');
  const head = el('div', 'device-head');
  const info = el('div', 'device-info');
  info.appendChild(el('div', 'device-name', profile.displayLabel || profile.deviceId.slice(0, 8)));
  const meta = [
    profile.label && profile.customLabel ? profile.label : '',
    profile.deviceId.slice(0, 10),
    timeAgo(profile.updatedAt),
    fmtBytes(profile.sizeBytes),
  ].filter(Boolean);
  info.appendChild(el('div', 'device-meta', meta.join(' · ')));
  head.appendChild(info);

  const actions = el('div', 'device-actions');
  const detail = el('div', 'device-detail');
  detail.hidden = true;

  const toggle = el('button', 'btn btn-sm', '摘要');
  toggle.type = 'button';
  toggle.addEventListener('click', async () => {
    detail.hidden = !detail.hidden;
    toggle.textContent = detail.hidden ? '摘要' : '收起';
    if (!detail.hidden && !state.details.has(profile.deviceId)) {
      detail.textContent = '读取中…';
      try {
        const full = await api(`./api/profiles/${profile.deviceId}`);
        state.details.set(profile.deviceId, full);
        detail.textContent = '';
        detail.appendChild(summaryBlock(full.settings || {}, full));
      } catch (error) {
        detail.textContent = error.message || '读取失败';
      }
    }
  });

  const rename = el('button', 'btn btn-sm', '重命名');
  rename.type = 'button';
  rename.addEventListener('click', () => {
    state.renameTarget = profile.deviceId;
    $('#renameHint').textContent = `${profile.label || '未知机型'} · ${profile.deviceId.slice(0, 10)}`;
    $('#renameInput').value = profile.customLabel || '';
    $('#renameDialog').showModal();
    requestAnimationFrame(() => $('#renameInput').focus());
  });

  const copy = el('button', 'btn btn-sm', '复制到…');
  copy.type = 'button';
  copy.addEventListener('click', () => {
    const others = state.profiles.filter((item) => item.deviceId !== profile.deviceId);
    if (!others.length) {
      toast('没有其它设备可以接收');
      return;
    }
    state.copySource = profile.deviceId;
    $('#copyHint').textContent = `来源：${profile.displayLabel || profile.deviceId.slice(0, 8)}`;
    const select = $('#copyTarget');
    select.textContent = '';
    for (const item of others) {
      const option = el('option', '', `${item.displayLabel || item.deviceId.slice(0, 8)}（${item.deviceId.slice(0, 8)}）`);
      option.value = item.deviceId;
      select.appendChild(option);
    }
    $('#copyDialog').showModal();
  });

  const remove = el('button', 'btn btn-sm btn-danger', '删除');
  remove.type = 'button';
  remove.addEventListener('click', async () => {
    if (!state.pendingDelete.has(profile.deviceId)) {
      state.pendingDelete.add(profile.deviceId);
      remove.textContent = '确认删除';
      setTimeout(() => {
        if (state.pendingDelete.delete(profile.deviceId)) remove.textContent = '删除';
      }, 4000);
      return;
    }
    state.pendingDelete.delete(profile.deviceId);
    try {
      await api(`./api/profiles/${profile.deviceId}`, { method: 'DELETE' });
      toast('已删除，该设备不会再自动重建');
      await load();
    } catch (error) {
      toast(error.message || '删除失败');
      remove.textContent = '删除';
    }
  });

  actions.append(toggle, rename, copy, remove);
  head.appendChild(actions);
  card.append(head, detail);
  return card;
}

function summaryBlock(settings, full) {
  const wrap = el('div', 'summary');
  const rows = [];

  const player = settings.player;
  if (player) {
    rows.push(['默认倍速', `${player.defaultSpeed ?? 1}x`]);
    rows.push(['控制栏隐藏', `${Math.round((player.autoHideMs ?? 3500) / 1000)} 秒`]);
    rows.push(['双击跳转', `${Math.round((player.doubleTapMs ?? 10000) / 1000)} 秒`]);
    rows.push([
      '控件位置',
      `${player.controlBottomPortrait ?? 0} / ${player.controlBottomLandscape ?? 0} dp`,
    ]);
    rows.push(['锐化', player.sharpen || 'Off']);
    rows.push(['帧率匹配', player.frameRateMatch ? '开' : '关']);
  }

  const style = settings.subtitleStyle;
  if (style) {
    rows.push(['字幕字号', `${style.size ?? 15} sp`]);
    rows.push(['字幕偏移', `${(style.offset ?? 0) / 1000} 秒`]);
    const color = (style.color ?? -1) >>> 0;
    rows.push(['字幕颜色', `#${color.toString(16).padStart(8, '0').slice(2).toUpperCase()}`]);
  }

  const items = settings.subtitleItems;
  if (items) {
    rows.push(['单独调过的作品', `${Object.keys(items).length} 部`]);
  }

  const cache = settings.cache;
  if (cache) {
    rows.push(['封面缓存', cache.coverEnabled ? fmtBytes(cache.coverMaxBytes) : '关闭']);
    rows.push(['视频缓存', cache.videoEnabled ? fmtBytes(cache.videoMaxBytes) : '关闭']);
  }

  if (settings.rules) {
    rows.push(['自定义解析规则', `${String(settings.rules).length} 字符`]);
  }

  if (!rows.length) {
    wrap.appendChild(el('p', 'hint', '这份配置里没有可识别的项。'));
  } else {
    const dl = el('dl', 'summary-rows');
    for (const [label, value] of rows) {
      dl.appendChild(el('dt', '', label));
      dl.appendChild(el('dd', '', String(value)));
    }
    wrap.appendChild(dl);
  }

  const details = document.createElement('details');
  details.appendChild(el('summary', '', '原始 JSON'));
  const pre = document.createElement('pre');
  pre.className = 'raw-json';
  pre.textContent = JSON.stringify(full, null, 2);
  details.appendChild(pre);
  wrap.appendChild(details);
  return wrap;
}

$('#refreshBtn').addEventListener('click', load);

$('#saveDir').addEventListener('click', async () => {
  const value = $('#dirInput').value.trim();
  if (!value) {
    toast('先填一个目录');
    return;
  }
  const button = $('#saveDir');
  button.disabled = true;
  try {
    const result = await api('./api/storage', {
      method: 'PUT',
      body: JSON.stringify({ profilesDir: value }),
    });
    toast(`已迁移 ${result.moved ?? 0} 个设备文件`);
    $('#dirInput').value = '';
    await load();
  } catch (error) {
    toast(error.message || '迁移失败');
  } finally {
    button.disabled = false;
  }
});

$('#renameCancel').addEventListener('click', () => $('#renameDialog').close());
$('#renameForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const label = $('#renameInput').value.trim();
  try {
    await api(`./api/profiles/${state.renameTarget}`, {
      method: 'PATCH',
      body: JSON.stringify({ customLabel: label }),
    });
    $('#renameDialog').close();
    toast(label ? '已重命名' : '已恢复默认名称');
    await load();
  } catch (error) {
    toast(error.message || '重命名失败');
  }
});

$('#copyCancel').addEventListener('click', () => $('#copyDialog').close());
$('#copyForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const target = $('#copyTarget').value;
  if (!target) return;
  try {
    await api(`./api/profiles/${state.copySource}/copy`, {
      method: 'POST',
      body: JSON.stringify({ targetDeviceId: target }),
    });
    $('#copyDialog').close();
    toast('已复制，去手机端点「从服务端恢复」生效');
    await load();
  } catch (error) {
    toast(error.message || '复制失败');
  }
});

$('#tokenForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const value = $('#tokenInput').value.trim();
  if (!value) {
    $('#tokenError').textContent = '请输入令牌';
    $('#tokenError').hidden = false;
    return;
  }
  localStorage.setItem('favour.token', value);
  $('#tokenDialog').close();
  load();
});

initTheme($('#themeBtn'));
load();
