import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const PLATFORM = path.join(ROOT, 'server.mjs');
const TOKEN = 'platform-test-token';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'allinone-sync-test-'));
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeoutMs = 8000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw lastError || new Error('waitFor timeout');
}

function writeMockService(dir) {
  const file = path.join(dir, 'mock-service.mjs');
  fs.writeFileSync(
    file,
    `import http from 'node:http';
const port = Number(process.env.PORT);
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, count: 3 }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});
server.listen(port, process.env.HOST || '127.0.0.1', () => {
  console.log('[mock] listening on ' + port);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
    'utf8',
  );
  return file;
}

async function launchPlatform({ tmp, servicePort, mockDir, basePath = '/sync' }) {
  const platformPort = await freePort();
  const config = {
    platform: {
      id: 'allinone-sync',
      name: 'Test Platform',
      port: platformPort,
      host: '127.0.0.1',
      basePath,
      tokenFile: path.join(tmp, 'data', 'token.txt'),
      logFile: path.join(tmp, 'logs', 'platform.log'),
      logMaxBytes: 1024 * 1024,
      logKeep: 3,
      healthIntervalMs: 250,
      autoStart: true,
      autoRestart: true,
    },
    services: [
      {
        id: 'mock-sync',
        name: 'Mock Sync',
        description: '测试用同步服务',
        kind: 'favour',
        dir: mockDir,
        entry: 'mock-service.mjs',
        host: '127.0.0.1',
        port: servicePort,
        healthPath: '/api/health',
        logFile: path.join(tmp, 'logs', 'mock-sync.log'),
      },
    ],
  };
  const configFile = path.join(tmp, 'services.json');
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2), 'utf8');
  const child = spawn(process.execPath, [PLATFORM], {
    cwd: ROOT,
    env: {
      ...process.env,
      ALLINONE_CONFIG: configFile,
      ALLINONE_LOCAL_CONFIG: path.join(tmp, 'no-local.json'),
      ALLINONE_TOKEN: TOKEN,
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => (output += chunk.toString('utf8')));
  const base = `http://127.0.0.1:${platformPort}`;
  await waitFor(async () => {
    const res = await fetch(base + '/api/health');
    return res.ok;
  });
  return { child, base, port: platformPort, configFile, getOutput: () => output };
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill();
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 3000);
  });
}

async function api(base, pathname, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.auth !== false) headers.Authorization = `Bearer ${TOKEN}`;
  const res = await fetch(base + pathname, { ...options, headers });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test('平台：鉴权、概览、启停重启与日志', async () => {
  const tmp = tempDir();
  const mockDir = path.join(tmp, 'mock');
  fs.mkdirSync(mockDir, { recursive: true });
  writeMockService(mockDir);
  const servicePort = await freePort();
  const platform = await launchPlatform({ tmp, servicePort, mockDir });

  try {
    const health = await api(platform.base, '/api/health', { auth: false });
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.service, 'allinone-sync');

    const unauthorized = await api(platform.base, '/api/overview', { auth: false });
    assert.equal(unauthorized.status, 401);

    const overview = await waitFor(async () => {
      const res = await api(platform.base, '/api/overview');
      const svc = res.data?.services?.[0];
      return svc && svc.health?.ok ? res : null;
    });
    const svc = overview.data.services[0];
    assert.equal(svc.id, 'mock-sync');
    assert.equal(svc.status, 'running');
    assert.equal(svc.running, true);
    assert.equal(svc.stats.items, 3);
    assert.equal(overview.data.summary.online, 1);

    const logs = await api(platform.base, '/api/logs?service=mock-sync&lines=50');
    assert.equal(logs.status, 200);
    assert.ok(logs.data.lines.some((line) => line.includes('[mock] listening')));

    const platformLogs = await api(platform.base, '/api/logs?service=platform&lines=50');
    assert.ok(platformLogs.data.lines.some((line) => line.includes('启动')));

    const allLogs = await api(platform.base, '/api/logs?service=all&lines=10');
    assert.ok(allLogs.data.logs.platform);
    assert.ok(Array.isArray(allLogs.data.logs['mock-sync']));

    const stopped = await api(platform.base, '/api/services/mock-sync/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'stop' }),
    });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.data.state.running, false);
    assert.equal(stopped.data.state.status, 'stopped');

    const started = await api(platform.base, '/api/services/mock-sync/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'start' }),
    });
    assert.equal(started.status, 200);
    assert.equal(started.data.ready, true);
    assert.equal(started.data.state.running, true);
    assert.equal(started.data.state.health.ok, true);

    const restarted = await api(platform.base, '/api/services/mock-sync/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'restart' }),
    });
    assert.equal(restarted.status, 200);
    assert.equal(restarted.data.ready, true);
    assert.equal(restarted.data.state.running, true);

    const badAction = await api(platform.base, '/api/services/mock-sync/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'destroy' }),
    });
    assert.equal(badAction.status, 400);

    const missing = await api(platform.base, '/api/services/not-exist/logs');
    assert.equal(missing.status, 404);

    const index = await fetch(platform.base + '/');
    assert.equal(index.status, 200);
    assert.ok((await index.text()).includes('AllInOne Sync'));

    const redirect = await fetch(platform.base + '/sync', { redirect: 'manual' });
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.get('location'), '/sync/');
  } finally {
    await api(platform.base, '/api/services/mock-sync/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'stop' }),
    }).catch(() => {});
    await stopChild(platform.child);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('平台：子进程异常退出后自动重启', async () => {
  const tmp = tempDir();
  const mockDir = path.join(tmp, 'mock');
  fs.mkdirSync(mockDir, { recursive: true });
  writeMockService(mockDir);
  const servicePort = await freePort();
  const platform = await launchPlatform({ tmp, servicePort, mockDir });

  try {
    const first = await waitFor(async () => {
      const res = await api(platform.base, '/api/overview');
      const svc = res.data?.services?.[0];
      return svc && svc.health?.ok ? svc : null;
    });
    const firstPid = first.pid;
    process.kill(firstPid);

    const restarted = await waitFor(
      async () => {
        const res = await api(platform.base, '/api/overview');
        const svc = res.data?.services?.[0];
        return svc && svc.running && svc.pid !== firstPid && svc.health?.ok ? svc : null;
      },
      10000,
    );
    assert.ok(restarted.restarts >= 1);
    assert.equal(restarted.status, 'running');

    const platformLogs = await api(platform.base, '/api/logs?service=platform&lines=100');
    assert.ok(platformLogs.data.lines.some((line) => line.includes('自动重启')));
  } finally {
    await api(platform.base, '/api/services/mock-sync/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'stop' }),
    }).catch(() => {});
    await stopChild(platform.child);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
