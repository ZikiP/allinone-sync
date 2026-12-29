import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * 中转站：跨设备文本、密钥与文件中转
 *
 * 环境变量：
 *   PORT                 监听端口，默认 8795
 *   HOST                 监听地址，默认 127.0.0.1
 *   BASE_PATH            挂载前缀，默认 /relay
 *   RELAY_DATA_DIR       数据目录，默认 ./data
 *   RELAY_AUTH           是否启用访问令牌，默认 off（仅依赖 Tailscale 等私有网络隔离）；设为 on 启用
 *   RELAY_TOKEN          访问令牌（启用鉴权时）；不设则读 <数据目录>/token.txt，仍没有则自动生成
 *   RELAY_TTL_HOURS      内容保留小时数，默认 72
 *   RELAY_MAX_FILE_MB    单文件上限（MB），默认 200
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'public');
const DATA_DIR = process.env.RELAY_DATA_DIR ? path.resolve(process.env.RELAY_DATA_DIR) : path.join(HERE, 'data');
const FILES_DIR = path.join(DATA_DIR, 'files');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const TOKEN_FILE = path.join(DATA_DIR, 'token.txt');
const PORT = Number(process.env.PORT || 8795);
const HOST = process.env.HOST || '127.0.0.1';
const BASE = (process.env.BASE_PATH || '/relay').replace(/\/+$/, '');

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const TTL_HOURS = positiveNumber(process.env.RELAY_TTL_HOURS ?? 72, 72);
const TTL_MS = TTL_HOURS * 60 * 60 * 1000;
const MAX_FILE_MB = positiveNumber(process.env.RELAY_MAX_FILE_MB ?? 200, 200);
const MAX_FILE_BYTES = Math.floor(MAX_FILE_MB * 1024 * 1024);
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_JSON_BYTES = 8 * 1024;
const SESSION_COOKIE = 'relay_session';
const SESSION_MAX_AGE = 30 * 24 * 60 * 60;
const AUTH_ENABLED = !['off', '0', 'false', 'no'].includes(
  String(process.env.RELAY_AUTH ?? 'off').trim().toLowerCase(),
);

fs.mkdirSync(FILES_DIR, { recursive: true });

let token = '';
if (AUTH_ENABLED) {
  token = (process.env.RELAY_TOKEN || '').trim();
  if (!token) {
    try {
      token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    } catch {
      token = '';
    }
  }
  if (!token) {
    token = crypto.randomBytes(24).toString('base64url');
    fs.writeFileSync(TOKEN_FILE, token + '\n', 'utf8');
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

let store = { version: 1, texts: [], files: [] };
const sseClients = new Set();

function json(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function textResponse(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('内容过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req, limit = MAX_JSON_BYTES) {
  let raw;
  try {
    raw = await readBody(req, limit);
  } catch (error) {
    if (error.status === 413) throw Object.assign(new Error('内容过大'), { status: 413 });
    throw error;
  }
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('invalid json'), { status: 400 });
  }
}

function tokensEqual(a, b) {
  if (!a || !b) return false;
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

function authOk(req) {
  if (!AUTH_ENABLED) return true;
  const header = req.headers.authorization || '';
  let given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!given) given = String(req.headers['x-relay-token'] || '').trim();
  if (!given) given = parseCookies(req.headers.cookie)[SESSION_COOKIE] || '';
  return tokensEqual(given, token);
}

function sessionCookie(req, value, maxAge) {
  const parts = [`${SESSION_COOKIE}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  parts.push(`Max-Age=${maxAge}`);
  if (String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') parts.push('Secure');
  return parts.join('; ');
}

function stripBase(pathname) {
  if (!BASE) return pathname;
  if (pathname.startsWith(BASE + '/')) return pathname.slice(BASE.length);
  return pathname;
}

function filePath(id) {
  return path.join(FILES_DIR, id);
}

function sanitizeName(raw) {
  let name = String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, '_')
    .trim();
  if (!name || name === '.' || name === '..') name = `file-${Date.now()}`;
  if (name.length > 180) name = name.slice(0, 180);
  return name;
}

function sanitizeType(raw) {
  const value = String(raw || '').split(';')[0].trim();
  return /^[\w.+-]+\/[\w.+-]+$/.test(value) && value.length <= 100 ? value : 'application/octet-stream';
}

function contentDisposition(name) {
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function saveStore() {
  const tmp = `${STORE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, STORE_FILE);
}

function removeDiskFile(id) {
  try {
    fs.rmSync(filePath(id), { force: true });
  } catch {
    /* 删除失败不影响内存状态 */
  }
}

function normalizeStoredItem(raw, kind) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  const createdAt = Number(raw.createdAt);
  const expiresAt = Number(raw.expiresAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) return null;
  if (kind === 'text') {
    if (typeof raw.content !== 'string') return null;
    return { id: raw.id, content: raw.content, size: Buffer.byteLength(raw.content, 'utf8'), createdAt, expiresAt };
  }
  if (typeof raw.name !== 'string' || !raw.name) return null;
  const size = Number(raw.size);
  if (!Number.isFinite(size) || size < 0) return null;
  return {
    id: raw.id,
    name: raw.name,
    size,
    type: typeof raw.type === 'string' ? raw.type : 'application/octet-stream',
    sha256: typeof raw.sha256 === 'string' ? raw.sha256 : '',
    createdAt,
    expiresAt,
  };
}

function loadStore() {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  } catch {
    raw = null;
  }
  const now = Date.now();
  const texts = (Array.isArray(raw?.texts) ? raw.texts : [])
    .map((item) => normalizeStoredItem(item, 'text'))
    .filter((item) => item && item.expiresAt > now);
  const files = (Array.isArray(raw?.files) ? raw.files : [])
    .map((item) => normalizeStoredItem(item, 'file'))
    .filter((item) => item && item.expiresAt > now && fs.existsSync(filePath(item.id)));
  store = { version: 1, texts, files };

  // 清理孤儿文件与上次中断留下的临时文件
  const activeIds = new Set(files.map((item) => item.id));
  try {
    for (const name of fs.readdirSync(FILES_DIR)) {
      if (!activeIds.has(name)) {
        try {
          fs.rmSync(path.join(FILES_DIR, name), { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }

  try {
    saveStore();
  } catch {
    /* 只读或磁盘问题时仍允许运行 */
  }
}

function purgeExpired() {
  const now = Date.now();
  const nextTexts = store.texts.filter((item) => item.expiresAt > now);
  const nextFiles = [];
  let filesRemoved = 0;
  for (const item of store.files) {
    if (item.expiresAt > now && fs.existsSync(filePath(item.id))) {
      nextFiles.push(item);
    } else {
      removeDiskFile(item.id);
      filesRemoved += 1;
    }
  }
  const changed = nextTexts.length !== store.texts.length || nextFiles.length !== store.files.length;
  if (!changed) return false;
  const textsRemoved = store.texts.length - nextTexts.length;
  store.texts = nextTexts;
  store.files = nextFiles;
  try {
    saveStore();
  } catch (error) {
    console.error(`[relay] 保存过期清理结果失败：${error.message}`);
  }
  console.log(`[relay] 过期清理 texts=${textsRemoved} files=${filesRemoved}`);
  broadcastChange();
  return true;
}

function stats() {
  const bytes = store.files.reduce((sum, item) => sum + item.size, 0);
  let latestAt = 0;
  for (const item of store.texts) latestAt = Math.max(latestAt, item.createdAt);
  for (const item of store.files) latestAt = Math.max(latestAt, item.createdAt);
  return { texts: store.texts.length, files: store.files.length, bytes, latestAt };
}

function broadcastChange() {
  for (const client of sseClients) {
    try {
      client.write('event: change\ndata: {}\n\n');
    } catch {
      sseClients.delete(client);
    }
  }
}

function listPayload() {
  purgeExpired();
  return {
    ok: true,
    now: Date.now(),
    authRequired: AUTH_ENABLED,
    ttlHours: TTL_HOURS,
    maxFileBytes: MAX_FILE_BYTES,
    maxTextBytes: MAX_TEXT_BYTES,
    texts: [...store.texts].sort((a, b) => b.createdAt - a.createdAt),
    files: [...store.files].sort((a, b) => b.createdAt - a.createdAt),
  };
}

function saveUpload(req, id) {
  return new Promise((resolve, reject) => {
    const tmp = path.join(FILES_DIR, `${id}.part`);
    const out = fs.createWriteStream(tmp);
    const hash = crypto.createHash('sha256');
    let size = 0;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      out.destroy();
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      reject(error);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_FILE_BYTES) {
        req.pause();
        const error = new Error(`文件不能超过 ${MAX_FILE_MB} MB`);
        error.status = 413;
        fail(error);
        return;
      }
      hash.update(chunk);
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => {
          if (!settled) req.resume();
        });
      }
    });
    req.on('aborted', () => fail(Object.assign(new Error('上传已中断'), { status: 400 })));
    req.on('error', (error) => fail(error));
    out.on('error', (error) => fail(error));

    req.on('end', () => {
      if (settled) return;
      out.end(() => {
        if (settled) return;
        settled = true;
        resolve({ tmp, size, sha256: hash.digest('hex') });
      });
    });
  });
}

function serveStatic(pathname, req, res) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.resolve(PUBLIC_DIR, `.${rel}`);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    textResponse(res, 403, 'forbidden');
    return;
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    textResponse(res, 404, 'not found');
    return;
  }
  if (!stat.isFile()) {
    textResponse(res, 404, 'not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const baseHref = BASE ? `${BASE}/` : '/';
  if (ext === '.html') {
    // Tailscale Serve 会剥掉挂载前缀，且访问 /relay（无末尾斜杠）时浏览器会按根路径解析 ./ 资源；
    // 注入 <base> 后无论从 /relay、/relay/ 还是根路径直连，资源与接口都落在正确前缀下。
    const body = Buffer.from(fs.readFileSync(filePath, 'utf8').replaceAll('__BASE_HREF__', baseHref), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath)
    .on('error', () => {
      if (!res.writableEnded) res.end();
    })
    .pipe(res);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', CSP);

  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    json(res, 400, { error: 'bad request' });
    return;
  }

  if (BASE && url.pathname === BASE) {
    res.writeHead(301, { Location: BASE + '/' + url.search, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  const pathname = stripBase(url.pathname);

  try {
    if (pathname === '/api/health' && req.method === 'GET') {
      purgeExpired();
      json(res, 200, {
        ok: true,
        service: 'relay',
        ...stats(),
        ttlHours: TTL_HOURS,
        maxFileBytes: MAX_FILE_BYTES,
        authRequired: AUTH_ENABLED,
      });
      return;
    }

    if (pathname === '/api/auth' && req.method === 'POST') {
      if (!AUTH_ENABLED) {
        json(res, 200, { ok: true, authRequired: false });
        return;
      }
      let body;
      try {
        body = await readJson(req, MAX_JSON_BYTES);
      } catch (error) {
        json(res, error.status || 400, { error: String(error.message || error) });
        return;
      }
      const given = typeof body.token === 'string' ? body.token.trim() : '';
      if (!tokensEqual(given, token)) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        json(res, 401, { error: '令牌不正确' });
        return;
      }
      json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, token, SESSION_MAX_AGE) });
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
        return;
      }

      if (!authOk(req)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }

      if (pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write('retry: 3000\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (pathname === '/api/items' && req.method === 'GET') {
        json(res, 200, listPayload());
        return;
      }

      if (pathname === '/api/items' && req.method === 'DELETE') {
        const texts = store.texts.length;
        const files = store.files.length;
        for (const item of store.files) removeDiskFile(item.id);
        store.texts = [];
        store.files = [];
        saveStore();
        broadcastChange();
        console.log(`[relay] 清空全部 texts=${texts} files=${files}`);
        json(res, 200, { ok: true, texts, files });
        return;
      }

      if (pathname === '/api/texts' && req.method === 'POST') {
        let body;
        try {
          body = await readJson(req, MAX_TEXT_BYTES + 64 * 1024);
        } catch (error) {
          json(res, error.status || 400, { error: String(error.message || error) });
          return;
        }
        const content = typeof body.content === 'string' ? body.content : '';
        if (!content.length) {
          json(res, 400, { error: '文本不能为空' });
          return;
        }
        const size = Buffer.byteLength(content, 'utf8');
        if (size > MAX_TEXT_BYTES) {
          json(res, 413, { error: `文本不能超过 ${Math.round(MAX_TEXT_BYTES / 1024)} KB` });
          return;
        }
        const createdAt = Date.now();
        const item = { id: crypto.randomUUID(), content, size, createdAt, expiresAt: createdAt + TTL_MS };
        store.texts.unshift(item);
        saveStore();
        broadcastChange();
        console.log(`[relay] 新增文本 id=${item.id} bytes=${size}`);
        json(res, 201, { ok: true, item });
        return;
      }

      const textMatch = pathname.match(/^\/api\/texts\/([^/]+)$/);
      if (textMatch && req.method === 'DELETE') {
        const id = decodeURIComponent(textMatch[1]);
        const index = store.texts.findIndex((item) => item.id === id);
        if (index < 0) {
          json(res, 404, { error: '文本不存在或已过期' });
          return;
        }
        const [removed] = store.texts.splice(index, 1);
        saveStore();
        broadcastChange();
        console.log(`[relay] 删除文本 id=${removed.id}`);
        json(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/files' && req.method === 'POST') {
        const name = sanitizeName(url.searchParams.get('name') || req.headers['x-file-name']);
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_FILE_BYTES) {
          json(res, 413, { error: `文件不能超过 ${MAX_FILE_MB} MB` }, { Connection: 'close' });
          req.resume();
          return;
        }
        const id = crypto.randomUUID();
        let uploaded;
        try {
          uploaded = await saveUpload(req, id);
        } catch (error) {
          const status = error.status || 500;
          if (status === 413) res.setHeader('Connection', 'close');
          json(res, status, { error: String(error.message || error) });
          if (status === 413) res.on('finish', () => req.destroy());
          return;
        }
        const finalPath = filePath(id);
        let stat;
        try {
          fs.renameSync(uploaded.tmp, finalPath);
          stat = fs.statSync(finalPath);
        } catch (error) {
          removeDiskFile(id);
          json(res, 500, { error: `保存文件失败：${error.message}` });
          return;
        }
        const createdAt = Date.now();
        const item = {
          id,
          name,
          size: stat.size,
          type: sanitizeType(req.headers['content-type']),
          sha256: uploaded.sha256,
          createdAt,
          expiresAt: createdAt + TTL_MS,
        };
        store.files.unshift(item);
        try {
          saveStore();
        } catch (error) {
          const index = store.files.indexOf(item);
          if (index >= 0) store.files.splice(index, 1);
          removeDiskFile(id);
          json(res, 500, { error: `保存索引失败：${error.message}` });
          return;
        }
        broadcastChange();
        console.log(`[relay] 新增文件 id=${item.id} name=${JSON.stringify(name)} bytes=${item.size}`);
        json(res, 201, { ok: true, item });
        return;
      }

      const downloadMatch = pathname.match(/^\/api\/files\/([^/]+)\/download$/);
      if (downloadMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const id = decodeURIComponent(downloadMatch[1]);
        const item = store.files.find((entry) => entry.id === id);
        if (!item || !fs.existsSync(filePath(id))) {
          json(res, 404, { error: '文件不存在或已过期' });
          return;
        }
        let stat;
        try {
          stat = fs.statSync(filePath(id));
        } catch {
          json(res, 404, { error: '文件不存在或已过期' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': item.type || 'application/octet-stream',
          'Content-Length': stat.size,
          'Content-Disposition': contentDisposition(item.name),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        fs.createReadStream(filePath(id))
          .on('error', () => {
            if (!res.writableEnded) res.end();
          })
          .pipe(res);
        return;
      }

      const fileMatch = pathname.match(/^\/api\/files\/([^/]+)$/);
      if (fileMatch && req.method === 'DELETE') {
        const id = decodeURIComponent(fileMatch[1]);
        const index = store.files.findIndex((item) => item.id === id);
        if (index < 0) {
          json(res, 404, { error: '文件不存在或已过期' });
          return;
        }
        const [removed] = store.files.splice(index, 1);
        removeDiskFile(removed.id);
        saveStore();
        broadcastChange();
        console.log(`[relay] 删除文件 id=${removed.id}`);
        json(res, 200, { ok: true });
        return;
      }

      json(res, 404, { error: 'not found' });
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(pathname, req, res);
      return;
    }

    json(res, 405, { error: 'method not allowed' });
  } catch (error) {
    console.error(`[relay] ${req.method} ${url.pathname} 失败：${error.stack || error}`);
    if (!res.headersSent) json(res, error.status || 500, { error: String(error.message || error) });
    else if (!res.writableEnded) res.end();
  }
});

const heartbeat = setInterval(() => {
  for (const client of sseClients) {
    try {
      client.write(': ping\n\n');
    } catch {
      sseClients.delete(client);
    }
  }
}, 25 * 1000);
heartbeat.unref();

const cleanupTimer = setInterval(() => purgeExpired(), 60 * 1000);
cleanupTimer.unref();

loadStore();

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') console.error(`[relay] 端口 ${PORT} 被占用`);
  else console.error(`[relay] server error: ${error.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const s = stats();
  console.log(`[relay] listening http://${HOST}:${PORT}${BASE}`);
  console.log(`[relay] data: ${DATA_DIR}`);
  console.log(`[relay] ttl=${TTL_HOURS}h maxFile=${MAX_FILE_MB}MB`);
  console.log(`[relay] texts=${s.texts} files=${s.files} bytes=${s.bytes}`);
  if (AUTH_ENABLED) console.log(`[relay] token: ${token.slice(0, 4)}… (完整令牌见 ${TOKEN_FILE})`);
  else console.log('[relay] auth: off（仅依赖私有网络隔离）');
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  clearInterval(heartbeat);
  clearInterval(cleanupTimer);
  for (const client of sseClients) {
    try {
      client.end();
    } catch {
      /* ignore */
    }
  }
  sseClients.clear();
  console.log(`[relay] 收到 ${signal}，正在退出`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (error) => {
  console.error(`[relay] uncaught exception: ${error.stack || error}`);
});
process.on('unhandledRejection', (reason) => {
  console.error(`[relay] unhandled rejection: ${reason instanceof Error ? reason.stack || reason : reason}`);
});
