export const $ = (selector, root = document) => root.querySelector(selector);

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function hueOf(text) {
  let hue = 0;
  for (const char of String(text)) hue = (hue * 31 + char.codePointAt(0)) % 360;
  return hue;
}

export function formatTime(ts) {
  if (!ts) return '未知时间';
  const date = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function extra(item, key) {
  return (item.extras || []).find((entry) => entry.key === key);
}

export function actressNames(item) {
  const entry = extra(item, 'actress');
  if (!entry || !entry.value) return [];
  return entry.value.split(/[,，、]/).map((name) => name.trim()).filter(Boolean);
}

export function fuzzyMatch(text, query) {
  const source = String(text || '').toLowerCase();
  const needle = String(query || '').replace(/\s+/g, '').toLowerCase();
  if (!needle) return true;
  if (source.includes(needle)) return true;
  let index = 0;
  for (const char of source) {
    if (char === needle[index]) index += 1;
    if (index === needle.length) return true;
  }
  return false;
}

export function matchesQuery(item, rawQuery) {
  const query = String(rawQuery || '').trim().toLowerCase();
  if (!query) return true;
  const extras = (item.extras || []).map((entry) => `${entry.label} ${entry.value}`).join(' ');
  return `${item.title || ''}\n${item.url}\n${(item.tags || []).join(' ')}\n${extras}`.toLowerCase().includes(query);
}

let toastTimer = 0;

export function toast(message) {
  const node = document.getElementById('toast');
  if (!node) return;
  node.textContent = message;
  node.hidden = false;
  node.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.classList.remove('is-visible');
    setTimeout(() => {
      node.hidden = true;
    }, 220);
  }, 3200);
}

export const ICON = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.6v12.8a1 1 0 0 0 1.53.85l10.2-6.4a1 1 0 0 0 0-1.7L9.53 4.75A1 1 0 0 0 8 5.6Z"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21s-7.5-4.6-9.4-9A5.3 5.3 0 0 1 12 6.5 5.3 5.3 0 0 1 21.4 12c-1.9 4.4-9.4 9-9.4 9Z"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 3.75h10A1.25 1.25 0 0 1 18.25 5v15.3l-6.25-3.9-6.25 3.9V5A1.25 1.25 0 0 1 7 3.75Z"/></svg>',
  tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 12.2V5.5a2 2 0 0 1 2-2h6.7a2 2 0 0 1 1.4.6l7 7a2 2 0 0 1 0 2.8l-6.7 6.7a2 2 0 0 1-2.8 0l-7-7a2 2 0 0 1-.6-1.4Z"/><circle cx="8.2" cy="8.2" r="1.3" fill="currentColor" stroke="none"/></svg>',
};
