import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * Zeno 同步服务（独立版）
 *
 * 从 Zeno 的 server/sync-api.mjs + db.mjs + merge.mjs 等模块抽出来的纯同步服务：
 *   - 只处理多设备同步（书架 / 进度 / 书签 / 插件 / 偏好 / 删除墓碑）
 *   - 不托管阅读器静态资源、不做抓取代理与渲染
 *   - 使用 Node 22 内置 node:sqlite，零 npm 依赖
 *
 * 环境变量：
 *   PORT              监听端口，默认 8794
 *   HOST              监听地址，默认 127.0.0.1
 *   ZENO_SYNC_DIR     数据目录，默认 ./data
 *   DB_PATH           SQLite 数据库路径，默认 <数据目录>/zeno.db
 *   SYNC_TOKEN        访问令牌；不设则读 <数据目录>/token.txt，仍没有则自动生成
 *   ZENO_LOG_FILE     可选：启用内置轮转日志文件
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8794);
const HOST = process.env.HOST || '127.0.0.1';
const BASE = (process.env.BASE_PATH || '').replace(/\/+$/, '');
const DATA_DIR = process.env.ZENO_SYNC_DIR ? path.resolve(process.env.ZENO_SYNC_DIR) : path.join(HERE, 'data');

fs.mkdirSync(DATA_DIR, { recursive: true });
if (!process.env.DB_PATH) process.env.DB_PATH = path.join(DATA_DIR, 'zeno.db');

const TOKEN_FILE = path.join(DATA_DIR, 'token.txt');
let token = (process.env.SYNC_TOKEN || '').trim();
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

const { installRotatingLog, logConfig } = await import('./log.mjs');
const LOG_FILE = installRotatingLog();
const { openDb, pruneHistory, stats } = await import('./db.mjs');
const { handleSyncApi } = await import('./sync-api.mjs');
const { makeAuth, json } = await import('./respond.mjs');
const { recordRequest } = await import('./metrics.mjs');
const { refreshAllowed, allowedHosts } = await import('./allowlist.mjs');

const auth = makeAuth(token);

function stripBase(pathname) {
  if (!BASE) return pathname;
  if (pathname === BASE) return '/';
  if (pathname.startsWith(BASE + '/')) return pathname.slice(BASE.length);
  return pathname;
}

const server = http.createServer(async (req, res) => {
  const startedAt = process.hrtime.bigint();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  let url;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  } catch {
    json(res, 400, { error: 'bad request' });
    return;
  }
  url.pathname = stripBase(url.pathname);

  res.on('finish', () => {
    recordRequest(url.pathname, res.statusCode, Number(process.hrtime.bigint() - startedAt) / 1e6);
  });

  try {
    if (await handleSyncApi(req, res, url, auth)) return;
    json(res, 404, { error: 'not found' });
  } catch (error) {
    console.error(`[zeno-sync] ${req.method} ${url.pathname} failed:`, error);
    if (!res.headersSent) {
      json(res, error.status || 500, { error: String(error.message || error) });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

process.on('uncaughtException', (error) => {
  console.error('[zeno-sync] uncaught exception:', error.stack ?? error);
});
process.on('unhandledRejection', (reason) => {
  console.error('[zeno-sync] unhandled rejection:', reason instanceof Error ? (reason.stack ?? reason) : reason);
});

openDb();
pruneHistory();
refreshAllowed();

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`[zeno-sync] 端口 ${PORT} 被占用`);
  } else {
    console.error('[zeno-sync] server error:', error.message);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const s = stats();
  console.log(`[zeno-sync] listening http://${HOST}:${PORT}${BASE}`);
  console.log(`[zeno-sync] db: ${process.env.DB_PATH}`);
  console.log(
    `[zeno-sync] shelf=${s.shelf} positions=${s.positions} bookmarks=${s.bookmarks} plugins=${s.plugins} seq=${s.seq}`,
  );
  console.log(`[zeno-sync] token: ${token.slice(0, 4)}… (完整令牌见 ${TOKEN_FILE})`);
  console.log(
    `[zeno-sync] log: ${LOG_FILE ? `${LOG_FILE}（${logConfig().maxBytes} bytes × ${logConfig().keep}）` : 'stdout only'}`,
  );
  console.log(`[zeno-sync] allowedHosts: ${allowedHosts().size}`);
});
