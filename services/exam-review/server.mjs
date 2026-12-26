import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { generateDailyPlan, dateKey } from './daily_plan.mjs';
import './js/merge.js';

const M = globalThis.ExamMerge;

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8793);
const HOST = process.env.HOST || '127.0.0.1';
// Tailscale Serve 的挂载路径；本机直连时无论带不带前缀都能访问
const BASE = (process.env.BASE_PATH || '/exam').replace(/\/+$/, '');
// 只暴露页面运行需要的文件，src / tools 等构建源文件不对外
const ALLOWED_TOP = new Set(['index.html', 'css', 'js', 'assets']);
const DATA_DIR = process.env.EXAM_DATA_DIR ? path.resolve(process.env.EXAM_DATA_DIR) : path.join(ROOT, 'data');
const PROGRESS_FILE = path.join(DATA_DIR, 'progress.json');
const DAILY_FILE = path.join(DATA_DIR, 'daily.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

// 文本类资源按 mtime 缓存 gzip 结果，避免每次请求重复压缩
const gzipCache = new Map();
function gzipBody(filePath, stat) {
  const key = `${stat.size}-${Math.floor(stat.mtimeMs)}`;
  let entry = gzipCache.get(filePath);
  if (!entry || entry.key !== key) {
    entry = { key, data: zlib.gzipSync(fs.readFileSync(filePath), { level: 6 }) };
    gzipCache.set(filePath, entry);
    if (gzipCache.size > 64) gzipCache.delete(gzipCache.keys().next().value);
  }
  return entry.data;
}

function stripBase(pathname) {
  if (!BASE) return pathname;
  if (pathname.startsWith(BASE + '/')) return pathname.slice(BASE.length);
  return pathname;
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function readProgressDoc() {
  try {
    const data = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
    if (!data || typeof data !== 'object') return M.emptyDoc();
    return M.normalizeDoc(data);
  } catch {
    return M.emptyDoc();
  }
}

function readProgressFile() {
  const doc = readProgressDoc();
  return { state: doc.state, updatedAt: doc.updatedAt };
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function getDailyPlan(forceRefresh = false) {
  const today = dateKey();
  let plan = null;
  if (!forceRefresh) {
    try {
      const saved = JSON.parse(fs.readFileSync(DAILY_FILE, 'utf8'));
      if (saved && saved.date === today && Array.isArray(saved.sections)) plan = saved;
    } catch {}
  }
  if (!plan) {
    const progress = readProgressFile();
    plan = generateDailyPlan(progress.state, today, { generatedBy: forceRefresh ? 'on-demand-refresh' : 'on-demand' });
    try { writeJsonAtomic(DAILY_FILE, plan); } catch (error) { console.error('[exam] write daily plan failed:', error.message); }
    console.log(`[exam] daily plan generated date=${plan.date} tasks=${plan.summary?.totalTasks ?? 0}`);
  }
  return plan;
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    sendText(res, 400, 'bad request');
    return;
  }

  const pathname = url.pathname;

  // /exam -> /exam/，否则页面里的相对路径（css/、js/、assets/）会解析到根路径
  if (BASE && pathname === BASE) {
    res.writeHead(301, { Location: BASE + '/' + url.search, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  const sub = stripBase(pathname);

  if (sub === '/api/health') {
    const doc = readProgressDoc();
    const entryCount =
      Object.keys(doc.state.pointState).length +
      Object.keys(doc.state.newsRead).length +
      Object.keys(doc.state.stars).length +
      Object.values(doc.state.dailyDone).reduce((sum, map) => sum + Object.keys(map).length, 0);
    sendJson(res, 200, {
      ok: true,
      service: 'exam-review',
      progressUpdatedAt: doc.updatedAt,
      progressEntries: entryCount,
    });
    return;
  }

  // 学习进度同步接口：供网页端同步进度、每日清单脚本读取
  // 写入走条目级合并（js/merge.js），多设备并发修改不同条目不会互相覆盖
  if (sub === '/api/progress') {
    if (req.method === 'GET') {
      const doc = readProgressDoc();
      sendJson(res, 200, { state: doc.state, versions: doc.versions, updatedAt: doc.updatedAt });
      return;
    }
    if (req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req, 2 * 1024 * 1024) || '{}');
        if (!body || typeof body.state !== 'object' || body.state === null) {
          sendJson(res, 400, { error: 'state is required' });
          return;
        }
        const base = readProgressDoc();
        const incoming = M.normalizeDoc({
          state: body.state,
          versions: body.versions,
          updatedAt: Number(body.updatedAt) || Date.now(),
        });
        const merged = M.mergeDocs(base, incoming);
        const changed = !M.docsEqual(base, merged);
        if (changed) {
          merged.updatedAt = Date.now();
          writeJsonAtomic(PROGRESS_FILE, merged);
        } else {
          merged.updatedAt = base.updatedAt || incoming.updatedAt || 0;
        }
        console.log(
          `[exam] progress ${changed ? 'merged' : 'unchanged'} updatedAt=${merged.updatedAt} pointState=${Object.keys(merged.state.pointState).length} dailyDoneDays=${Object.keys(merged.state.dailyDone).length}`,
        );
        sendJson(res, 200, {
          ok: true,
          changed,
          updatedAt: merged.updatedAt,
          state: merged.state,
          versions: merged.versions,
        });
      } catch (error) {
        sendJson(res, error.status || 400, { error: String(error.message || error) });
      }
      return;
    }
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }

  // 今日复习清单：优先返回 07:30 计划任务生成的文件，缺失或过期时按当前进度即时生成
  if (sub === '/api/daily' && req.method === 'GET') {
    try {
      const force = url.searchParams.get('refresh') === '1';
      sendJson(res, 200, getDailyPlan(force));
    } catch (error) {
      sendJson(res, 500, { error: String(error.message || error) });
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }

  let decoded;
  try {
    decoded = decodeURIComponent(sub);
  } catch {
    sendText(res, 400, 'bad request');
    return;
  }
  if (decoded.includes('\0')) {
    sendText(res, 400, 'bad request');
    return;
  }

  const rel = decoded === '/' ? '/index.html' : decoded;
  const filePath = path.normalize(path.join(ROOT, rel));
  if (!filePath.startsWith(ROOT + path.sep)) {
    sendText(res, 403, 'forbidden');
    return;
  }
  const top = path.relative(ROOT, filePath).split(path.sep)[0];
  if (!ALLOWED_TOP.has(top)) {
    sendText(res, 404, 'not found');
    return;
  }

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    sendText(res, 404, 'not found');
    return;
  }
  if (!stat.isFile()) {
    sendText(res, 404, 'not found');
    return;
  }

  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const compressible = stat.size > 1024 && /^(text\/|application\/json|image\/svg)/.test(type);
  const useGzip = compressible && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}${useGzip ? '-gz' : ''}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
    res.end();
    return;
  }

  const headers = {
    'Content-Type': type,
    'Cache-Control': 'no-cache',
    ETag: etag,
    'Last-Modified': stat.mtime.toUTCString(),
  };
  if (compressible) headers['Vary'] = 'Accept-Encoding';
  if (useGzip) {
    const body = gzipBody(filePath, stat);
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath)
    .on('error', () => {
      res.destroy();
    })
    .pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`[exam] listening http://${HOST}:${PORT}${BASE}/`);
  console.log(`[exam] data: ${DATA_DIR}`);
});
