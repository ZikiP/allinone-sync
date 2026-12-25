import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'server.mjs');
const TOKEN = 'zeno-sync-test-token';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zeno-sync-test-'));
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

async function waitForHealth(base) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return;
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('zeno-sync health timeout');
}

async function launch() {
  const dataDir = tempDir();
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd: path.join(HERE, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      ZENO_SYNC_DIR: dataDir,
      SYNC_TOKEN: TOKEN,
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
  return { child, base, dataDir };
}

function stop(server) {
  return new Promise((resolve) => {
    if (server.child.exitCode !== null) return resolve();
    server.child.once('exit', () => resolve());
    server.child.kill();
    setTimeout(() => resolve(), 2000);
  });
}

async function api(base, pathname, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (options.auth !== false) headers.Authorization = `Bearer ${TOKEN}`;
  const res = await fetch(base + pathname, { ...options, headers });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

const plugin = {
  id: 'demo',
  origin: 'imported',
  data: JSON.stringify({ format: 'zeno-plugin@1', meta: { id: 'demo', name: 'Demo' }, entry: 'https://example.com/list' }),
  updatedAt: 1000,
};

test('zeno-sync：推送、拉取、幂等、冲突与删除墓碑', async () => {
  const server = await launch();
  try {
    const health = await api(server.base, '/api/health', { auth: false });
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.dbPath, undefined);

    const authedHealth = await api(server.base, '/api/health');
    assert.ok(authedHealth.data.dbPath);

    const unauthorized = await api(server.base, '/api/sync/pull?since=0', { auth: false });
    assert.equal(unauthorized.status, 401);

    const push = await api(server.base, '/api/sync/push', {
      method: 'POST',
      body: JSON.stringify({
        deviceId: 'phone',
        seq: 0,
        plugins: [plugin],
        shelf: [{ pluginId: 'demo', slug: 'a', title: '作品A', cover: '', addedAt: 1000, updatedAt: 1000 }],
        positions: [{ pluginId: 'demo', slug: 'a', chapterId: 'c1', percent: 40, updatedAt: 1000 }],
        settings: [{ key: 'theme', value: '"dark"', updatedAt: 1000 }],
        deletes: [],
      }),
    });
    assert.equal(push.status, 200);
    assert.equal(push.data.ok, true);
    assert.equal(push.data.applied.shelf, 1);
    assert.equal(push.data.applied.positions, 1);

    const pulled = await api(server.base, '/api/sync/pull?since=0&deviceId=phone');
    assert.equal(pulled.status, 200);
    assert.equal(pulled.data.shelf.length, 1);
    assert.equal(pulled.data.shelf[0].title, '作品A');
    assert.equal(pulled.data.positions[0].percent, 40);
    assert.ok(pulled.data.seq > 0);

    const unchanged = await api(server.base, `/api/sync/pull?since=${pulled.data.seq}&deviceId=phone`);
    assert.equal(unchanged.data.unchanged, true);

    const again = await api(server.base, '/api/sync/push', {
      method: 'POST',
      body: JSON.stringify({ deviceId: 'phone', shelf: [{ pluginId: 'demo', slug: 'a', title: '旧标题', cover: '', addedAt: 1000, updatedAt: 900 }] }),
    });
    assert.equal(again.status, 200);
    assert.equal(again.data.applied.shelf, 0);

    await api(server.base, '/api/sync/push', {
      method: 'POST',
      body: JSON.stringify({
        deviceId: 'tablet',
        shelf: [{ pluginId: 'demo', slug: 'a', title: '新标题', cover: '', addedAt: 1000, updatedAt: 2000 }],
        positions: [{ pluginId: 'demo', slug: 'a', chapterId: 'c1', percent: 80, updatedAt: 2000 }],
      }),
    });
    const updated = await api(server.base, '/api/sync/pull?since=0&deviceId=tablet');
    assert.equal(updated.data.shelf[0].title, '新标题');
    assert.equal(updated.data.positions[0].percent, 80);

    await api(server.base, '/api/sync/push', {
      method: 'POST',
      body: JSON.stringify({ deviceId: 'phone', deletes: [{ kind: 'shelf', id: 'demo/a', updatedAt: 3000 }] }),
    });
    const afterDelete = await api(server.base, '/api/sync/pull?since=0&deviceId=phone');
    assert.equal(afterDelete.data.shelf.length, 0);

    await api(server.base, '/api/sync/push', {
      method: 'POST',
      body: JSON.stringify({
        deviceId: 'old-device',
        shelf: [{ pluginId: 'demo', slug: 'a', title: '复活', cover: '', addedAt: 1000, updatedAt: 1500 }],
      }),
    });
    const stillDeleted = await api(server.base, '/api/sync/pull?since=0&deviceId=phone');
    assert.equal(stillDeleted.data.shelf.length, 0);

    const forgotten = await api(server.base, '/api/sync/forget-plugin', {
      method: 'POST',
      body: JSON.stringify({ id: 'demo', deviceId: 'phone' }),
    });
    assert.equal(forgotten.status, 200);
    assert.equal(forgotten.data.ok, true);

    const badJson = await fetch(server.base + '/api/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: '{',
    });
    assert.equal(badJson.status, 400);

    const badShape = await api(server.base, '/api/sync/push', {
      method: 'POST',
      body: JSON.stringify({ deviceId: 'x', settings: 'not-an-array' }),
    });
    assert.equal(badShape.status, 400);

    const clients = await api(server.base, '/api/sync/clients');
    assert.equal(clients.status, 200);
    assert.ok(clients.data.clients.length >= 2);

    const metrics = await api(server.base, '/api/metrics');
    assert.equal(metrics.status, 200);
    assert.ok(metrics.data.requests > 0);
  } finally {
    await stop(server);
    fs.rmSync(server.dataDir, { recursive: true, force: true });
  }
});
