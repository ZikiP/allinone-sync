// 主题切换：auto（跟随系统）→ light → dark 三态循环。
// 只操作 <html data-theme>，具体色值由 app.css 的 :root / [data-theme] 决定。
const KEY = 'favour.theme';
const CYCLE = ['auto', 'light', 'dark'];

const LABELS = {
  auto: { title: '主题：跟随系统（点击切换）', icon: 'auto' },
  light: { title: '主题：浅色（点击切换）', icon: 'light' },
  dark: { title: '主题：暗色（点击切换）', icon: 'dark' },
};

const ICONS = {
  auto: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  light: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  dark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>',
};

function readTheme() {
  try {
    const value = localStorage.getItem(KEY);
    return CYCLE.includes(value) ? value : 'auto';
  } catch {
    return 'auto';
  }
}

function applyTheme(mode) {
  const root = document.documentElement;
  if (mode === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', mode);
}

function paint(button, mode) {
  if (!button) return;
  const label = LABELS[mode];
  button.title = label.title;
  button.setAttribute('aria-label', label.title);
  button.innerHTML = ICONS[label.icon];
}

export function initTheme(button) {
  let mode = readTheme();
  applyTheme(mode);
  paint(button, mode);
  button?.addEventListener('click', () => {
    mode = CYCLE[(CYCLE.indexOf(mode) + 1) % CYCLE.length];
    try {
      localStorage.setItem(KEY, mode);
    } catch {
      // 存不了也能当场生效
    }
    applyTheme(mode);
    paint(button, mode);
  });
}
