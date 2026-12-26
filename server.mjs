import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, ROOT, VERSION } from './lib/config.mjs';
import { createLogger } from './lib/logger.mjs';
import { createSupervisor } from './lib/supervisor.mjs';

/**
 * AllInOne Sync 平台服务
 *
 * 定位：多设备同步服务的统一控制面。
 *   - 每个 sync 服务是 services/ 下独立的文件夹项目，由平台拉起子进程管理
 *   - 统一健康检查、同步统计、启停/重启、独立日志与聚合日志
 *   - 自身提供 Bearer 鉴权的管理 API 与网页面板，供 Ops 面板接入
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'public');
const STARTED_AT = Date.now();

const config = loadConfig();
const { platform, services, backup } = config;
let backupRunning = false;
const PORT = Number(process.env.PORT || platform.port);
const HOST = process.env.HOST || platform.host;

fs.mkdirSync(path.dirname(platform.tokenFile), { recursive: true });
fs.mkdirSync(platform.dataDir, { recursive: true });

let token = (process.env.ALLINONE_TOKEN || '').trim();
if (!token) {
  try {
    token = fs.readFileSync(platform.tokenFile, 'utf8').trim();
  } catch {
    token = '';
  }
}
if (!token) {
  token = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(platform.tokenFile, token + '\n', 'utf8');
}

const logger = createLogger(platform.logFile, {
  maxBytes: platform.logMaxBytes,
  keep: platform.logKeep,
});
const supervisor = createSupervisor({ platform, services, logger });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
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

function authOk(req) {
  const header = req.headers.authorization || '';
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!given || !token) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function stripBase(pathname) {
  const base = platform.basePath;
  if (!base) return pathname;
  if (pathname === base) return '/';
  if (pathname.startsWith(base + '/')) return pathname.slice(base.length);
  return pathname;
}

function readBackupState() {
  try {
    return JSON.parse(fs.readFileSync(backup.stateFile, 'utf8'));
  } catch {
    return null;
  }
}

function backupPublicConfig() {
  return {
    dir: backup.dir,
    oneDriveDir: backup.oneDriveDir || '',
    keepLocal: backup.keepLocal,
    keepDaily: backup.keepDaily,
    keepWeekly: backup.keepWeekly,
    keepMonthly: backup.keepMonthly,
    includeTokens: backup.includeTokens,
    includeLogs: backup.includeLogs,
    scheduleTime: backup.scheduleTime,
  };
}

function overview() {
  const states = supervisor.getStates();
  const online = states.filter((s) => s.health && s.health.ok).length;
  const running = states.filter((s) => s.running).length;
  const backupState = readBackupState();
  const backupStale =
    !backupState ||
    backupState.ok !== true ||
    !backupState.lastRun ||
    Date.now() - Date.parse(backupState.lastRun) > 36 * 60 * 60 * 1000;
  return {
    ok: true,
    platform: {
      id: platform.id,
      name: platform.name,
      description: platform.description,
      version: VERSION,
      port: PORT,
      basePath: platform.basePath,
      uptimeSeconds: Math.max(0, Math.round((Date.now() - STARTED_AT) / 1000)),
      startedAt: STARTED_AT,
      healthIntervalMs: platform.healthIntervalMs,
      configFile: config.configFile,
      localConfigFile: config.localFile,
    },
    summary: {
      total: states.length,
      online,
      running,
      stopped: states.filter((s) => s.status === 'stopped').length,
      unhealthy: states.filter((s) => s.status === 'unhealthy').length,
      crashed: states.filter((s) => s.status === 'crashed' || s.status === 'failed').length,
    },
    backup: {
      config: backupPublicConfig(),
      state: backupState,
      running: backupRunning,
      stale: backupStale,
    },
    services: states,
  };
}

function runBackupProcess() {
  return new Promise((resolve) => {
    const script = path.join(HERE, 'scripts', 'backup.mjs');
    const child = spawn(process.execPath, [script], {
      cwd: ROOT,
      env: {
        ...process.env,
        ALLINONE_ROOT: ROOT,
        ALLINONE_CONFIG: config.configFile,
        ALLINONE_LOCAL_CONFIG: config.localFile || path.join(ROOT, 'services.local.json'),
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const append = (chunk) => {
      output += chunk.toString('utf8');
      if (output.length > 200000) output = output.slice(-200000);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, 10 * 60 * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? 1 : code, output: output.trim() });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: 1, output: String(error.message || error) });
    });
  });
}

function parseLines(value, fallback = 200) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), 2000);
}

function serveStatic(pathname, res) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    json(res, 403, { error: 'forbidden' });
    return;
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    json(res, 400, { error: 'bad request' });
    return;
  }

  const base = platform.basePath;
  if (base && url.pathname === base) {
    res.writeHead(301, { Location: base + '/' + url.search, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  const pathname = stripBase(url.pathname);

  try {
    if (pathname === '/api/health') {
      const states = supervisor.getStates();
      json(res, 200, {
        ok: true,
        service: platform.id,
        version: VERSION,
        uptimeSeconds: Math.max(0, Math.round((Date.now() - STARTED_AT) / 1000)),
        services: states.length,
        online: states.filter((s) => s.health && s.health.ok).length,
        timestamp: Date.now(),
      });
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (!authOk(req)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }

      if ((pathname === '/api/overview' || pathname === '/api/state') && req.method === 'GET') {
        json(res, 200, overview());
        return;
      }

      if (pathname === '/api/backup' && req.method === 'GET') {
        json(res, 200, {
          ok: true,
          config: backupPublicConfig(),
          state: readBackupState(),
          running: backupRunning,
        });
        return;
      }

      if (pathname === '/api/backup' && req.method === 'POST') {
        if (backupRunning) {
          json(res, 409, { error: '备份正在进行中，请稍候' });
          return;
        }
        backupRunning = true;
        logger.write('INFO', '[backup] 手动备份开始');
        try {
          const result = await runBackupProcess();
          logger.write('INFO', `[backup] 手动备份结束 code=${result.code}`);
          if (result.output) logger.write('INFO', `[backup] ${result.output.split(/\r?\n/).join(' | ')}`);
          json(res, 200, {
            ok: result.code === 0,
            code: result.code,
            output: result.output,
            state: readBackupState(),
          });
        } catch (error) {
          logger.write('ERROR', `[backup] 手动备份失败：${error.message}`);
          json(res, 500, { error: String(error.message || error) });
        } finally {
          backupRunning = false;
        }
        return;
      }

      if (pathname === '/api/logs' && req.method === 'GET') {
        const serviceId = url.searchParams.get('service') || 'platform';
        const lines = parseLines(url.searchParams.get('lines'));
        try {
          json(res, 200, supervisor.getLogs(serviceId, lines));
        } catch (error) {
          json(res, error.status || 500, { error: String(error.message || error) });
        }
        return;
      }

      const logsMatch = pathname.match(/^\/api\/services\/([^/]+)\/logs$/);
      if (logsMatch && req.method === 'GET') {
        const serviceId = decodeURIComponent(logsMatch[1]);
        const lines = parseLines(url.searchParams.get('lines'));
        try {
          json(res, 200, supervisor.getLogs(serviceId, lines));
        } catch (error) {
          json(res, error.status || 500, { error: String(error.message || error) });
        }
        return;
      }

      const actionMatch = pathname.match(/^\/api\/services\/([^/]+)\/action$/);
      if (actionMatch && req.method === 'POST') {
        const serviceId = decodeURIComponent(actionMatch[1]);
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          json(res, 400, { error: 'invalid json' });
          return;
        }
        const action = String(body.action || '');
        if (!['start', 'stop', 'restart'].includes(action)) {
          json(res, 400, { error: '不支持的操作，仅支持 start / stop / restart' });
          return;
        }
        try {
          logger.write('INFO', `[action] ${serviceId} ${action}`);
          let result;
          let ready = null;
          if (action === 'start') {
            result = await supervisor.start(serviceId);
            ready = await supervisor.waitReady(serviceId);
          } else if (action === 'stop') {
            result = await supervisor.stop(serviceId);
          } else {
            result = await supervisor.restart(serviceId);
            ready = await supervisor.waitReady(serviceId);
          }
          logger.write('INFO', `[action] ${serviceId} ${action} -> ${result.status}${ready === null ? '' : ` ready=${ready}`}`);
          json(res, 200, {
            ok: true,
            action,
            result,
            ready,
            state: supervisor.getState(serviceId),
          });
        } catch (error) {
          logger.write('ERROR', `[action] ${serviceId} ${action} 失败：${error.message}`);
          json(res, error.status || 500, { error: String(error.message || error) });
        }
        return;
      }

      const serviceMatch = pathname.match(/^\/api\/services\/([^/]+)$/);
      if (serviceMatch && req.method === 'GET') {
        try {
          json(res, 200, supervisor.getState(decodeURIComponent(serviceMatch[1])));
        } catch (error) {
          json(res, error.status || 500, { error: String(error.message || error) });
        }
        return;
      }

      json(res, 404, { error: 'not found' });
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(pathname, res);
      return;
    }

    json(res, 405, { error: 'method not allowed' });
  } catch (error) {
    logger.write('ERROR', `[http] ${req.method} ${url.pathname} 失败：${error.message}`);
    if (!res.headersSent) json(res, 500, { error: String(error.message || error) });
  }
});

server.on('error', (error) => {
  logger.write('ERROR', `[platform] 监听失败：${error.message}`);
  console.error(`[allinone-sync] 监听失败：${error.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  logger.write('INFO', `[platform] ${platform.name} v${VERSION} 启动 http://${HOST}:${PORT}${platform.basePath || ''}`);
  logger.write('INFO', `[platform] 配置：${config.configFile}${config.localFile ? ` + ${config.localFile}` : ''}`);
  logger.write('INFO', `[platform] 日志：${platform.logFile}`);
  logger.write('INFO', `[platform] 服务：${services.map((s) => `${s.id}:${s.port}`).join(', ')}`);
  console.log(`[allinone-sync] http://${HOST}:${PORT}${platform.basePath || ''}`);
  console.log(`[allinone-sync] token: ${token.slice(0, 4)}… (完整令牌见 ${platform.tokenFile})`);
  console.log(`[allinone-sync] log: ${platform.logFile}`);
  console.log(`[allinone-sync] services: ${services.map((s) => `${s.id}@${s.port}`).join(', ')}`);

  supervisor.startPolling();

  if (platform.autoStart !== false) {
    (async () => {
      for (const svc of services) {
        try {
          await supervisor.start(svc.id);
        } catch (error) {
          logger.write('ERROR', `[platform] 自动启动 ${svc.id} 失败：${error.message}`);
        }
      }
    })();
  }
});

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  logger.write('INFO', `[platform] 收到 ${signal}，正在停止全部服务`);
  try {
    await supervisor.stopAll();
  } catch {
    /* ignore */
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('uncaughtException', (error) => {
  logger.write('ERROR', `[platform] uncaught exception: ${error.stack || error}`);
});
process.on('unhandledRejection', (reason) => {
  logger.write('ERROR', `[platform] unhandled rejection: ${reason instanceof Error ? (reason.stack || reason) : reason}`);
});
