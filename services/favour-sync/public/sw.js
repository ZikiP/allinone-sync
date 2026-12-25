const CACHE = 'favour-shell-v7';
const SHELL = [
  './',
  './index.html',
  './devices.html',
  './app.css',
  './layout.css',
  './cards.css',
  './detail.css',
  './devices.css',
  './ui.js',
  './cards.js',
  './app.js',
  './versions.js',
  './devices.js',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.includes('/api/')) return;

  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => caches.match('./index.html')),
    );
    return;
  }

  /*
   * 静态资源走网络优先，断网再回落缓存。
   * 原来用的是缓存优先，而 index.html 走的是网络优先 —— 两者混起来
   * 会出现「HTML 是新的、JS 是旧的」，页面上元素在，但点了没反应
   * （新按钮的样式来自新 HTML，事件绑定却还在旧 JS 里）。
   * 自用服务延迟极低，优先拿最新的更省心。
   */
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request)),
  );
});
