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

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'exam-review-test-'));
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
  throw new Error('exam-review health timeout');
}

test('exam-review：健康检查、进度同步与每日清单', async () => {
  const dataDir = tempDir();
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd: path.join(HERE, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      BASE_PATH: '/exam',
      EXAM_DATA_DIR: dataDir,
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;

  try {
    await waitForHealth(base);

    const health = await (await fetch(base + '/api/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'exam-review');
    const prefixedHealth = await (await fetch(base + '/exam/api/health')).json();
    assert.equal(prefixedHealth.ok, true);

    const empty = await (await fetch(base + '/api/progress')).json();
    assert.equal(empty.state, null);

    const savedAt = 1700000000000;
    const save = await fetch(base + '/api/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: { done: ['gj-1', 'gj-2'], current: 'gj-3' }, updatedAt: savedAt }),
    });
    assert.equal(save.status, 200);
    const saved = await save.json();
    assert.equal(saved.ok, true);
    assert.equal(saved.updatedAt, savedAt);

    const progress = await (await fetch(base + '/api/progress')).json();
    assert.deepEqual(progress.state.done, ['gj-1', 'gj-2']);
    assert.equal(progress.updatedAt, savedAt);
    assert.ok(fs.existsSync(path.join(dataDir, 'progress.json')));

    const invalid = await fetch(base + '/api/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: null }),
    });
    assert.equal(invalid.status, 400);

    const daily = await (await fetch(base + '/api/daily')).json();
    assert.ok(daily.date);
    assert.ok(Array.isArray(daily.sections));
    assert.ok(fs.existsSync(path.join(dataDir, 'daily.json')));

    const prefixedProgress = await (await fetch(base + '/exam/api/progress')).json();
    assert.deepEqual(prefixedProgress.state.done, ['gj-1', 'gj-2']);
  } finally {
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill();
      setTimeout(() => resolve(), 2000);
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
