import { $, el, hostOf, hueOf, extra, toast, ICON } from './ui.js';
import { groupItems, versionOf } from './versions.js';

let detailItem = null;
let detailGroup = null;

function detailNode(id) {
  return document.getElementById(id);
}

function initDetail() {
  const dialog = detailNode('detailDialog');
  if (!dialog) return;

  detailNode('detailClose')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  detailNode('detailPlay')?.addEventListener('click', () => {
    if (detailItem) playItem(detailItem);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initDetail, { once: true });
} else {
  initDetail();
}

// group 是同一个作品的一组版本，卡片按作品出，不再一条版本一张卡
export function renderCard(group) {
  const item = group.primary;
  const actress = extra(item, 'actress');
  const date = extra(item, 'releaseDate');
  const multi = group.versions.length > 1;

  const card = el('article', 'card');
  card.dataset.id = item.id;

  const hit = el('button', 'card-hit');
  hit.type = 'button';
  hit.setAttribute('aria-label', `查看 ${group.title || item.url} 的详情`);
  hit.addEventListener('click', () => openDetail(group));
  card.append(hit);

  const cover = el('div', 'card-cover');
  const fallback = el(
    'div',
    'cover-fallback',
    group.code || hostOf(item.url).slice(0, 1).toUpperCase(),
  );
  fallback.style.setProperty('--h', hueOf(group.code || hostOf(item.url)));
  cover.append(fallback);

  if (group.cover) {
    const img = el('img', 'cover-img');
    img.src = group.cover;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('load', () => img.classList.add('is-loaded'));
    img.addEventListener('error', () => img.remove());
    cover.append(img);
  }

  const play = el('button', 'card-play');
  play.type = 'button';
  const preferredLabel = versionOf(item).label;
  play.title = multi ? `播放（${preferredLabel}）` : '播放';
  play.setAttribute('aria-label', multi
    ? `播放 ${group.title || item.url}（${preferredLabel}）`
    : `播放 ${group.title || item.url}`);
  play.innerHTML = ICON.play;
  play.addEventListener('click', (event) => {
    event.stopPropagation();
    playItem(item);
  });
  cover.append(play);

  if (group.favorite) {
    const fav = el('span', 'card-fav');
    fav.innerHTML = ICON.heart;
    fav.title = '最爱';
    cover.append(fav);
  }

  if (date && date.value) {
    cover.append(el('span', 'card-date', date.value));
  }

  // 卡片上只留番号：版本信息放在详情页的版本选择里
  const body = el('div', 'card-body');
  if (group.code || (actress && actress.value)) {
    const codeRow = el('div', 'card-code-row');
    if (group.code) codeRow.append(el('span', 'card-code', group.code));
    if (actress && actress.value) codeRow.append(el('span', 'card-actress', actress.value));
    body.append(codeRow);
  }

  body.append(el('div', 'card-title', group.title || hostOf(item.url)));

  card.append(cover, body);
  return card;
}

export function renderActressCard(stat, onOpen) {
  const card = el('article', 'actress-card');
  card.dataset.key = stat.key;

  const hit = el('button', 'actress-hit');
  hit.type = 'button';
  hit.setAttribute('aria-label', `查看 ${stat.name} 的作品`);
  hit.addEventListener('click', onOpen);
  card.append(hit);

  const avatar = el('span', 'actress-avatar', stat.name.slice(0, 1).toUpperCase());
  avatar.style.setProperty('--h', hueOf(stat.key));

  const body = el('span', 'actress-body');
  body.append(
    el('span', 'actress-name', stat.name),
    el('span', 'actress-count', `${stat.count} 部作品`),
  );

  card.append(avatar, body);
  return card;
}

// 合集（系列）卡片：封面 + 系列名 + 作品数，与演员卡同一套视觉语言
export function renderCollectionCard(stat, onOpen) {
  const card = el('article', 'collection-card');
  card.dataset.key = stat.key;

  const hit = el('button', 'collection-hit');
  hit.type = 'button';
  hit.setAttribute('aria-label', `查看合集 ${stat.label}`);
  hit.addEventListener('click', onOpen);
  card.append(hit);

  const cover = el('div', 'collection-cover');
  const fallback = el('div', 'cover-fallback', stat.label.slice(0, 1).toUpperCase());
  fallback.style.setProperty('--h', hueOf(stat.key));
  cover.append(fallback);
  if (stat.cover) {
    const img = el('img', 'cover-img');
    img.src = stat.cover;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('load', () => img.classList.add('is-loaded'));
    img.addEventListener('error', () => img.remove());
    cover.append(img);
  }
  card.append(cover);

  const body = el('span', 'collection-body');
  body.append(
    el('span', 'collection-name', stat.label),
    el('span', 'collection-count', `${stat.count} 部作品`),
  );
  card.append(body);
  return card;
}

export function openDetail(target) {
  const group = target && Array.isArray(target.versions)
    ? target
    : groupItems(target ? [target] : [])[0];
  const dialog = detailNode('detailDialog');
  if (!group || !dialog) return;

  detailGroup = group;
  showVersion(group, group.primary);
  if (!dialog.open) dialog.showModal();
}

// 切版本只换详情页的内容，弹窗不关
function showVersion(group, item) {
  detailItem = item;
  const info = versionOf(item);

  const cover = detailNode('detailCover');
  cover.replaceChildren();

  const fallback = el(
    'div',
    'detail-cover-fallback',
    group.code || hostOf(item.url).slice(0, 1).toUpperCase(),
  );
  fallback.style.setProperty('--h', hueOf(group.code || hostOf(item.url)));
  cover.append(fallback);

  if (item.cover || group.cover) {
    const img = el('img');
    img.src = item.cover || group.cover;
    img.alt = '';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => img.remove());
    cover.append(img);
  }

  const codeBox = detailNode('detailCode');
  codeBox.replaceChildren();
  if (info.base) codeBox.append(el('span', 'card-code', info.base));

  renderVersions(group, item, info);

  detailNode('detailTitle').textContent = item.title || group.title || hostOf(item.url);

  const meta = detailNode('detailMeta');
  meta.replaceChildren();
  const rows = [
    ['actress', '演员'],
    ['releaseDate', '发售'],
    ['publisher', '厂商'],
    ['director', '导演'],
  ];
  for (const [key, label] of rows) {
    const entry = extra(item, key);
    if (!entry || !entry.value) continue;
    const row = el('div', 'detail-row');
    row.append(el('span', 'detail-label', label), el('span', 'detail-value', entry.value));
    meta.append(row);
  }
  meta.hidden = meta.childNodes.length === 0;

  const open = detailNode('detailOpen');
  if (open) open.href = item.url;
  const play = detailNode('detailPlay');
  if (play) play.textContent = info.versioned ? `播放（${info.label}）` : '播放';
}

function renderVersions(group, item, info) {
  const wrap = detailNode('detailVersions');
  if (!wrap) return;
  wrap.replaceChildren();

  const single = group.versions.length <= 1;
  wrap.hidden = single && !info.versioned;
  if (wrap.hidden) return;

  for (const version of group.versions) {
    const versionInfo = versionOf(version);
    const active = version.id === item.id;
    const button = el(
      'button',
      'detail-version'
        + (active ? ' is-active' : '')
        + (versionInfo.cnSub ? ' is-cn' : versionInfo.uncensored ? ' is-uncensored' : ''),
      versionInfo.label,
    );
    button.type = 'button';
    button.title = `${versionInfo.label} · ${version.title || version.url}`;
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    if (version.id === group.primary.id && !single) {
      button.append(el('span', 'detail-version-tag', '默认'));
    }
    button.addEventListener('click', () => {
      if (active) return;
      showVersion(group, version);
    });
    wrap.append(button);
  }
}

export function playItem(item) {
  const dialog = detailNode('detailDialog');
  if (dialog && dialog.open) dialog.close();

  const isAndroid = /Android/i.test(navigator.userAgent);

  if (!isAndroid) {
    toast('当前不是 Android 设备，已打开原网页播放');
    window.open(item.url, '_blank', 'noopener,noreferrer');
    return;
  }

  const fallback = encodeURIComponent(item.url);
  const intentUrl =
    `intent://play?url=${encodeURIComponent(item.url)}` +
    `#Intent;scheme=favourplayer;package=com.ziki.favourplayer;` +
    `S.browser_fallback_url=${fallback};end`;

  const started = Date.now();
  window.location.href = intentUrl;
  setTimeout(() => {
    if (document.visibilityState === 'visible' && Date.now() - started < 6000) {
      toast('没拉起 FavourPlayer？请确认已安装，或点「打开原页」');
    }
  }, 1800);
}
