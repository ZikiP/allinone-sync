import { $, el, formatTime, actressNames, extra, fuzzyMatch, matchesQuery, ICON } from './ui.js';
import { renderCard, renderActressCard, renderCollectionCard } from './cards.js';
import { groupItems } from './versions.js';
import { initTheme } from './theme.js';

const els = {
  syncLine: $('#syncLine'),
  refresh: $('#refreshBtn'),
  search: $('#search'),
  tabs: [...document.querySelectorAll('.tab')],
  cLibrary: $('#cLibrary'),
  cCollections: $('#cCollections'),
  cActresses: $('#cActresses'),
  cFavorites: $('#cFavorites'),
  title: $('#title'),
  count: $('#count'),
  clearActress: $('#clearActress'),
  list: $('#list'),
  empty: $('#empty'),
  pager: $('#pager'),
  prev: $('#prev'),
  next: $('#next'),
  pageInfo: $('#pageInfo'),
  changeToken: $('#changeToken'),
  hideBtn: $('#hideBtn'),
  cleanBtn: $('#cleanBtn'),
  tokenDialog: $('#tokenDialog'),
  tokenForm: $('#tokenForm'),
  tokenInput: $('#tokenInput'),
  tokenError: $('#tokenError'),
};

const PAGE_SIZE = 12;

// 本地隐藏收藏：只影响这个浏览器的显示，不动服务端、不影响其它设备，缓存照常保留。
// 是否显示收藏完全由这个开关决定；干净模式不参与显示判断。
const HIDDEN_KEY = 'favour.hidden';
function readHidden() {
  try {
    return localStorage.getItem(HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

// 对外可见的收藏：只由本地隐藏开关（眼睛）决定。
// 干净模式只暂停服务端同步，不影响这里；其状态下 load() 会用本地缓存填充 state.data。
function visibleItems() {
  if (state.hidden) return [];
  return state.data.items || [];
}

// 同一部作品的多版本合成一组，列表按作品出卡
function allGroups() {
  return groupItems(visibleItems());
}
const state = {
  data: { items: [] },
  view: 'library',
  query: '',
  actress: null,
  series: null,
  page: 1,
  pages: 1,
  offline: false,
  clean: false,
  hidden: readHidden(),
};

/* ---------- load / auth ---------- */

function setSyncLine(text) {
  els.syncLine.textContent = text;
}

function openTokenDialog(message = '') {
  els.tokenError.textContent = message;
  els.tokenError.hidden = !message;
  els.tokenInput.value = '';
  if (!els.tokenDialog.open) els.tokenDialog.showModal();
  requestAnimationFrame(() => els.tokenInput.focus());
}

async function load() {
  const token = localStorage.getItem('favour.token');
  if (!token) {
    openTokenDialog('请先输入桌面端「手机同步」里显示的访问令牌。');
    return;
  }

  setSyncLine('正在同步…');
  try {
    const response = await fetch('./api/items', {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
    if (response.status === 401) {
      localStorage.removeItem('favour.token');
      openTokenDialog('令牌无效或已更换，请重新输入。');
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    state.clean = data.cleanMode === true;
    if (state.clean) {
      // 干净模式只暂停同步：服务端不再返回收藏，但浏览端的显示由眼睛单独控制。
      // 这里用本地缓存继续显示，缓存照常保留；关掉盾牌后会自动拉回最新数据。
      const cached = localStorage.getItem('favour.cache');
      if (cached) {
        try {
          state.data = JSON.parse(cached);
          state.offline = false;
          setSyncLine(`同步已暂停 · ${formatTime(state.data.syncedAt || state.data.updatedAt)} 的本地数据`);
        } catch {
          state.data = { items: [], updatedAt: data.updatedAt, syncedAt: data.syncedAt };
          setSyncLine('同步已暂停');
        }
      } else {
        state.data = { items: [], updatedAt: data.updatedAt, syncedAt: data.syncedAt };
        setSyncLine('同步已暂停');
      }
      updateToggles();
      render();
      return;
    }
    state.data = {
      items: Array.isArray(data.items) ? data.items : [],
      updatedAt: data.updatedAt,
      // syncedAt 才是「整体同步时间」：收藏快照和设备偏好任一更新都会刷新它
      syncedAt: data.syncedAt || data.updatedAt,
    };
    state.offline = false;
    localStorage.setItem('favour.cache', JSON.stringify(state.data));
    setSyncLine(`同步于 ${formatTime(state.data.syncedAt)}`);
    updateToggles();
    render();
  } catch (error) {
    const cached = localStorage.getItem('favour.cache');
    if (cached) {
      try {
        state.data = JSON.parse(cached);
        state.offline = true;
        setSyncLine(`离线数据 · ${formatTime(state.data.syncedAt || state.data.updatedAt)}`);
        render();
        return;
      } catch {
        // fall through
      }
    }
    setSyncLine(`连接失败：${error.message || '无法访问服务'}`);
    render();
  }
}

els.tokenForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const token = els.tokenInput.value.trim();
  if (!token) {
    els.tokenError.textContent = '请输入访问令牌';
    els.tokenError.hidden = false;
    return;
  }
  localStorage.setItem('favour.token', token);
  els.tokenDialog.close();
  load();
});

els.tokenDialog.addEventListener('cancel', (event) => {
  if (!localStorage.getItem('favour.token')) event.preventDefault();
});

els.changeToken.addEventListener('click', () => openTokenDialog(''));

/* ---------- views ---------- */

function setView(view) {
  if (state.view === view) return;
  state.view = view;
  state.query = '';
  state.actress = null;
  state.series = null;
  state.page = 1;
  els.search.value = '';
  els.search.placeholder = searchPlaceholder(view);
  render();
  window.scrollTo({ top: 0 });
}

function searchPlaceholder(view) {
  if (view === 'actresses') return '搜索演员…';
  if (view === 'collections') return '搜索系列…';
  return '搜索标题、番号、演员…';
}

function setActress(key) {
  state.view = 'library';
  state.actress = key;
  state.series = null;
  state.page = 1;
  state.query = '';
  els.search.value = '';
  els.search.placeholder = searchPlaceholder(state.view);
  render();
  window.scrollTo({ top: 0 });
}

function setSeries(key) {
  state.view = 'library';
  state.series = key;
  state.actress = null;
  state.page = 1;
  state.query = '';
  els.search.value = '';
  els.search.placeholder = searchPlaceholder(state.view);
  render();
  window.scrollTo({ top: 0 });
}

function paginate(items) {
  const total = items.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  state.page = Math.min(Math.max(1, state.page), pages);
  const start = (state.page - 1) * PAGE_SIZE;
  return { items: items.slice(start, start + PAGE_SIZE), total, pages, page: state.page };
}

/* ---------- selectors ---------- */

function actressStats() {
  const map = new Map();
  for (const item of visibleItems()) {
    for (const name of actressNames(item)) {
      const key = name.toLowerCase();
      if (!map.has(key)) map.set(key, { key, name, count: 0 });
      map.get(key).count += 1;
    }
  }
  return [...map.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'),
  );
}

// 系列（合集）统计：按作品去重计数，封面取最新一部，与桌面端/App 口径一致。
function seriesStats() {
  const map = new Map();
  const works = new Map();
  for (const item of visibleItems()) {
    const entry = extra(item, 'series');
    const label = entry && entry.value ? String(entry.value).trim() : '';
    if (!label) continue;
    const key = label.toLowerCase();
    const workKey = groupItems([item])[0]?.key || `item:${item.id}`;
    if (!works.has(key)) works.set(key, new Set());
    const workSet = works.get(key);
    const counted = !workSet.has(workKey);
    workSet.add(workKey);
    const prev = map.get(key);
    const createdAt = Number(item.createdAt) || 0;
    map.set(key, {
      key,
      label: prev ? prev.label : label,
      count: (prev ? prev.count : 0) + (counted ? 1 : 0),
      cover: !prev || createdAt >= prev.latestAt ? (item.cover || prev?.cover || '') : (prev.cover || ''),
      latestAt: Math.max(prev ? prev.latestAt : 0, createdAt),
    });
  }
  return [...map.values()].sort(
    (a, b) => b.count - a.count || b.latestAt - a.latestAt || a.label.localeCompare(b.label, 'zh-Hans-CN'),
  );
}

function filteredGroups() {
  let items = visibleItems();
  if (state.view === 'favorites') items = items.filter((item) => item.favorite);
  if (state.actress) {
    items = items.filter((item) =>
      actressNames(item).some((name) => name.toLowerCase() === state.actress),
    );
  }
  if (state.series) {
    items = items.filter((item) => {
      const entry = extra(item, 'series');
      return entry && entry.value && String(entry.value).trim().toLowerCase() === state.series;
    });
  }
  return groupItems(items.filter((item) => matchesQuery(item, state.query)))
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt);
}

/* ---------- render ---------- */

function render() {
  const stats = actressStats();
  const series = seriesStats();
  const groups = allGroups();
  const favoriteCount = groups.filter((group) => group.favorite).length;

  els.cLibrary.textContent = String(groups.length);
  els.cCollections.textContent = String(series.length);
  els.cActresses.textContent = String(stats.length);
  els.cFavorites.textContent = String(favoriteCount);
  for (const tab of els.tabs) {
    const active = tab.dataset.view === state.view;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  }

  if (state.view === 'actresses') {
    renderActressView(stats);
    return;
  }
  if (state.view === 'collections') {
    renderCollectionsView(series);
    return;
  }
  renderItemView();
}

function renderItemView() {
  const groups = filteredGroups();
  const pageData = paginate(groups);

  els.list.className = 'list';
  els.list.replaceChildren();
  els.pager.hidden = !(pageData.total > 0 && pageData.pages > 1);
  els.clearActress.hidden = !(state.actress || state.series);

  const label = state.actress
    ? `演员 · ${actressStats().find((stat) => stat.key === state.actress)?.name || state.actress}`
    : state.series
      ? `合集 · ${seriesStats().find((stat) => stat.key === state.series)?.label || state.series}`
      : state.view === 'favorites'
        ? '最爱'
        : '全部收藏';
  els.title.textContent = label;
  const versionTotal = groups.reduce((total, group) => total + group.versions.length, 0);
  els.count.textContent = versionTotal > groups.length
    ? `${groups.length} 部 · ${versionTotal} 个版本`
    : `${groups.length} 部`;

  if (!groups.length) {
    els.empty.hidden = false;
    renderEmpty();
    return;
  }

  els.empty.hidden = true;
  for (const group of pageData.items) els.list.append(renderCard(group));

  state.pages = pageData.pages;
  els.pageInfo.textContent = `第 ${pageData.page} / ${pageData.pages} 页 · 共 ${pageData.total} 部`;
  els.prev.disabled = pageData.page <= 1;
  els.next.disabled = pageData.page >= pageData.pages;
}

function renderActressView(stats) {
  const filtered = stats.filter((stat) => fuzzyMatch(stat.name, state.query));

  els.list.className = 'list list--actresses';
  els.list.replaceChildren();
  els.pager.hidden = true;
  els.clearActress.hidden = true;
  els.title.textContent = '演员';
  els.count.textContent = `${filtered.length} 位`;

  if (!filtered.length) {
    els.empty.hidden = false;
    renderEmpty();
    return;
  }

  els.empty.hidden = true;
  for (const stat of filtered) {
    els.list.append(renderActressCard(stat, () => setActress(stat.key)));
  }
}

function renderCollectionsView(series) {
  const filtered = series.filter((stat) => fuzzyMatch(stat.label, state.query));

  els.list.className = 'list';
  els.list.replaceChildren();
  els.pager.hidden = true;
  els.clearActress.hidden = true;
  els.title.textContent = '合集';
  els.count.textContent = `${filtered.length} 个系列`;

  if (!filtered.length) {
    els.empty.hidden = false;
    renderEmpty();
    return;
  }

  els.empty.hidden = true;
  for (const stat of filtered) {
    els.list.append(renderCollectionCard(stat, () => setSeries(stat.key)));
  }
}

function renderEmpty() {
  els.empty.replaceChildren();
  const query = state.query.trim();
  const icon = el('div', 'empty-icon');
  icon.innerHTML = state.view === 'actresses'
    ? ICON.tag
    : state.view === 'collections'
      ? ICON.bookmark
      : state.view === 'favorites'
        ? ICON.heart
        : ICON.bookmark;
  els.empty.append(icon);

  // 本地隐藏收藏：给个中性提示说明怎么恢复，不泄露任何内容。
  if (state.hidden) {
    els.empty.append(
      el('h2', null, '收藏已隐藏'),
      el('p', null, '点页脚的眼睛图标即可恢复显示。'),
    );
    return;
  }

  if (state.view === 'actresses') {
    els.empty.append(
      el('h2', null, query ? '没有匹配的演员' : '还没有演员信息'),
      el('p', null, query ? '换个关键词试试。' : '收藏带解析字段的作品后会自动出现。'),
    );
    return;
  }

  if (state.view === 'collections') {
    els.empty.append(
      el('h2', null, query ? '没有匹配的合集' : '还没有合集'),
      el('p', null, query ? '换个关键词试试。' : '收藏带「系列」字段的作品后会自动汇总成合集。'),
    );
    return;
  }

  if (state.view === 'favorites') {
    els.empty.append(
      el('h2', null, query ? '没有匹配的收藏' : '还没有最爱的作品'),
      el('p', null, query ? '换个关键词试试。' : '在桌面端卡片上点爱心加入最爱。'),
    );
    return;
  }

  els.empty.append(
    el('h2', null, query ? '没有匹配的收藏' : '还没有收藏'),
    el('p', null, query ? '换个关键词试试。' : '在桌面端收藏作品后会自动同步到这里。'),
  );
}

/* ---------- events ---------- */

els.tabs.forEach((tab) => tab.addEventListener('click', () => setView(tab.dataset.view)));

els.search.addEventListener('input', () => {
  state.query = els.search.value;
  state.page = 1;
  render();
});

els.refresh.addEventListener('click', load);

function updateToggles() {
  els.cleanBtn.classList.toggle('is-on', state.clean);
  els.cleanBtn.setAttribute('aria-pressed', state.clean ? 'true' : 'false');
  els.hideBtn.classList.toggle('is-on', state.hidden);
  els.hideBtn.setAttribute('aria-pressed', state.hidden ? 'true' : 'false');
}

// 隐藏收藏：纯本地切换，不碰服务端、缓存照常保留，关掉立刻恢复。
els.hideBtn.addEventListener('click', () => {
  const next = !state.hidden;
  state.hidden = next;
  try {
    if (next) localStorage.setItem(HIDDEN_KEY, '1');
    else localStorage.removeItem(HIDDEN_KEY);
  } catch {
    // 存不了也能当场生效，只是刷新后不记得
  }
  updateToggles();
  render();
});

els.cleanBtn.addEventListener('click', async () => {
  const token = localStorage.getItem('favour.token');
  if (!token) {
    openTokenDialog();
    return;
  }
  els.cleanBtn.disabled = true;
  const previous = state.clean;
  const next = !previous;
  // 先把界面切过去，别等网络回来 —— 之前就是这里等得太久，看着像没反应
  state.clean = next;
  updateToggles();
  try {
    const response = await fetch('./api/privacy', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ cleanMode: next }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    // 干净模式只暂停同步，不清本地缓存：显示照旧由眼睛控制，关掉盾牌后 load() 会自动拉回最新数据。
    await load();
  } catch (error) {
    state.clean = previous;
    updateToggles();
    setSyncLine(`切换失败：${error.message || '无法访问服务'}`);
  } finally {
    els.cleanBtn.disabled = false;
  }
});

els.prev.addEventListener('click', () => {
  if (state.page <= 1) return;
  state.page -= 1;
  render();
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

els.next.addEventListener('click', () => {
  if (state.page >= state.pages) return;
  state.page += 1;
  render();
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

els.clearActress.addEventListener('click', () => {
  state.actress = null;
  state.series = null;
  state.page = 1;
  render();
});

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

initTheme(document.getElementById('themeBtn'));
load();
