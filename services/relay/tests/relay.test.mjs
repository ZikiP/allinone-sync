import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'server.mjs');
const TOKEN = 'relay-test-token';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function waitFor(fn, timeoutMs = 8000, intervalMs = 120) {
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

async function launch({ dataDir, port, env = {} }) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: path.dirname(SERVER),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      BASE_PATH: '/relay',
      RELAY_DATA_DIR: dataDir,
      RELAY_AUTH: 'on',
      RELAY_TOKEN: TOKEN,
      ...env,
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => (output += chunk.toString('utf8')));
  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    const res = await fetch(base + '/api/health');
    return res.ok;
  });
  return { child, base, getOutput: () => output };
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill();
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 2500);
  });
}

async function login(base) {
  const res = await fetch(base + '/relay/api/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie');
  assert.ok(cookie && cookie.includes('relay_session='));
  return cookie.split(';')[0];
}

test('中转站：鉴权、文本、文件上传下载、实时事件与清空', async () => {
  const dataDir = tempDir();
  const port = await freePort();
  const server = await launch({ dataDir, port, env: { RELAY_MAX_FILE_MB: '0.001', RELAY_TTL_HOURS: '72' } });
  const authJson = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

  try {
    const health = await fetch(server.base + '/relay/api/health').then((res) => res.json());
    assert.equal(health.ok, true);
    assert.equal(health.service, 'relay');
    assert.equal(health.texts, 0);
    assert.equal(health.files, 0);

    const redirect = await fetch(server.base + '/relay', { redirect: 'manual' });
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.get('location'), '/relay/');

    const page = await fetch(server.base + '/relay/');
    assert.equal(page.status, 200);
    const pageHtml = await page.text();
    assert.ok(pageHtml.includes('中转站'));
    assert.ok(pageHtml.includes('<base href="/relay/">'), '注入挂载前缀对应的 base 路径');
    assert.ok((page.headers.get('content-security-policy') || '').includes("default-src 'self'"));
    assert.ok((page.headers.get('content-security-policy') || '').includes("base-uri 'self'"));

    const noAuth = await fetch(server.base + '/relay/api/items');
    assert.equal(noAuth.status, 401);

    const wrongBearer = await fetch(server.base + '/relay/api/items', {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongBearer.status, 401);

    const badLogin = await fetch(server.base + '/relay/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-token' }),
    });
    assert.equal(badLogin.status, 401);

    const cookie = await login(server.base);

    const initial = await fetch(server.base + '/relay/api/items', { headers: { Cookie: cookie } }).then((res) => res.json());
    assert.equal(initial.ok, true);
    assert.equal(initial.ttlHours, 72);
    assert.deepEqual(initial.texts, []);

    const keyText = '-----BEGIN PRIVATE KEY-----\nabc 中文\n-----END PRIVATE KEY-----';
    const createdText = await fetch(server.base + '/relay/api/texts', {
      method: 'POST',
      headers: authJson,
      body: JSON.stringify({ content: keyText }),
    });
    assert.equal(createdText.status, 201);
    const textItem = (await createdText.json()).item;
    assert.equal(textItem.content, keyText);
    assert.equal(textItem.expiresAt - textItem.createdAt, 72 * 60 * 60 * 1000);

    const secondText = await fetch(server.base + '/relay/api/texts', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'second' }),
    });
    assert.equal(secondText.status, 201);
    const secondItem = (await secondText.json()).item;

    const list = await fetch(server.base + '/relay/api/items', { headers: authJson }).then((res) => res.json());
    assert.equal(list.texts.length, 2);
    assert.equal(list.texts[0].id, secondItem.id);
    assert.equal(list.texts[1].id, textItem.id);

    const deletedText = await fetch(server.base + `/relay/api/texts/${textItem.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.equal(deletedText.status, 200);
    assert.equal((await fetch(server.base + '/relay/api/items', { headers: authJson }).then((res) => res.json())).texts.length, 1);

    const sseAbort = new AbortController();
    const sseRes = await fetch(server.base + '/relay/api/events', {
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get('content-type') || '').includes('text/event-stream'));
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseText = '';
    const readUntil = async (needle, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (!sseText.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`SSE 等待超时：${needle}`);
        const { value, done } = await reader.read();
        if (done) break;
        sseText += decoder.decode(value, { stream: true });
      }
    };
    await readUntil('retry:');
    await fetch(server.base + '/relay/api/texts', {
      method: 'POST',
      headers: authJson,
      body: JSON.stringify({ content: 'sse-trigger' }),
    });
    await readUntil('event: change');
    assert.ok(sseText.includes('event: change'));
    sseAbort.abort();
    await reader.cancel().catch(() => {});

    const fileBytes = Buffer.concat([Buffer.from([0, 1, 2, 255]), crypto.randomBytes(120)]);
    const expectedSha = crypto.createHash('sha256').update(fileBytes).digest('hex');
    const fileName = '密钥 测试.bin';
    const uploaded = await fetch(server.base + `/relay/api/files?name=${encodeURIComponent(fileName)}`, {
      method: 'POST',
      headers: { ...authJson, 'Content-Type': 'application/octet-stream' },
      body: fileBytes,
    });
    assert.equal(uploaded.status, 201);
    const fileItem = (await uploaded.json()).item;
    assert.equal(fileItem.name, fileName);
    assert.equal(fileItem.size, fileBytes.length);
    assert.equal(fileItem.sha256, expectedSha);

    const downloadNoAuth = await fetch(server.base + `/relay/api/files/${fileItem.id}/download`);
    assert.equal(downloadNoAuth.status, 401);

    const download = await fetch(server.base + `/relay/api/files/${fileItem.id}/download`, {
      headers: { Cookie: cookie },
    });
    assert.equal(download.status, 200);
    const disposition = download.headers.get('content-disposition') || '';
    assert.ok(disposition.startsWith('attachment; filename="'));
    assert.ok(disposition.includes(`filename*=UTF-8''${encodeURIComponent(fileName)}`));
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), fileBytes);

    const head = await fetch(server.base + `/relay/api/files/${fileItem.id}/download`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get('content-length')), fileBytes.length);

    const tooLarge = await fetch(server.base + '/relay/api/files?name=big.bin', {
      method: 'POST',
      headers: { ...authJson, 'Content-Type': 'application/octet-stream' },
      body: crypto.randomBytes(4096),
    });
    assert.equal(tooLarge.status, 413);
    const afterTooLarge = await fetch(server.base + '/relay/api/items', { headers: authJson }).then((res) => res.json());
    assert.equal(afterTooLarge.files.length, 1);

    const deletedFile = await fetch(server.base + `/relay/api/files/${fileItem.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.equal(deletedFile.status, 200);
    const gone = await fetch(server.base + `/relay/api/files/${fileItem.id}/download`, {
      headers: authJson,
    });
    assert.equal(gone.status, 404);
    assert.equal(fs.existsSync(path.join(dataDir, 'files', fileItem.id)), false);

    const cleared = await fetch(server.base + '/relay/api/items', {
      method: 'DELETE',
      headers: authJson,
    });
    assert.equal(cleared.status, 200);
    const clearedBody = await cleared.json();
    assert.ok(clearedBody.texts >= 1);

    const finalItems = await fetch(server.base + '/relay/api/items', { headers: authJson }).then((res) => res.json());
    assert.equal(finalItems.texts.length, 0);
    assert.equal(finalItems.files.length, 0);
  } finally {
    await stopChild(server.child);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('中转站：关闭令牌后无需鉴权即可访问', async () => {
  const dataDir = tempDir();
  const port = await freePort();
  const server = await launch({ dataDir, port, env: { RELAY_AUTH: 'off' } });

  try {
    const health = await fetch(server.base + '/relay/api/health').then((res) => res.json());
    assert.equal(health.authRequired, false);

    const items = await fetch(server.base + '/relay/api/items');
    assert.equal(items.status, 200);
    const list = await items.json();
    assert.equal(list.authRequired, false);

    const textRes = await fetch(server.base + '/relay/api/texts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'no-token-needed' }),
    });
    assert.equal(textRes.status, 201);
    const textItem = (await textRes.json()).item;

    const fileBytes = Buffer.from('public-on-tailnet');
    const uploaded = await fetch(server.base + '/relay/api/files?name=hello.txt', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: fileBytes,
    });
    assert.equal(uploaded.status, 201);
    const fileItem = (await uploaded.json()).item;

    const download = await fetch(server.base + `/relay/api/files/${fileItem.id}/download`);
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), fileBytes);

    const sseRes = await fetch(server.base + '/relay/api/events');
    assert.equal(sseRes.status, 200);
    await sseRes.body.cancel();

    await fetch(server.base + `/relay/api/texts/${textItem.id}`, { method: 'DELETE' });
    await fetch(server.base + `/relay/api/files/${fileItem.id}`, { method: 'DELETE' });
    const finalItems = await fetch(server.base + '/relay/api/items').then((res) => res.json());
    assert.equal(finalItems.texts.length, 0);
    assert.equal(finalItems.files.length, 0);
  } finally {
    await stopChild(server.child);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('中转站：过期内容自动清理并删除磁盘文件', async () => {
  const dataDir = tempDir();
  const port = await freePort();
  const server = await launch({ dataDir, port, env: { RELAY_TTL_HOURS: '0.0004', RELAY_MAX_FILE_MB: '1' } });
  const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

  try {
    const textRes = await fetch(server.base + '/relay/api/texts', {
      method: 'POST',
      headers,
      body: JSON.stringify({ content: 'temporary' }),
    });
    assert.equal(textRes.status, 201);

    const fileRes = await fetch(server.base + '/relay/api/files?name=a.txt', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'text/plain' },
      body: 'hello',
    });
    assert.equal(fileRes.status, 201);
    const fileItem = (await fileRes.json()).item;
    assert.equal(fs.existsSync(path.join(dataDir, 'files', fileItem.id)), true);

    await sleep(1900);

    const health = await fetch(server.base + '/relay/api/health').then((res) => res.json());
    assert.equal(health.texts, 0);
    assert.equal(health.files, 0);
    assert.equal(health.bytes, 0);

    const items = await fetch(server.base + '/relay/api/items', { headers }).then((res) => res.json());
    assert.equal(items.texts.length, 0);
    assert.equal(items.files.length, 0);
    assert.equal(fs.existsSync(path.join(dataDir, 'files', fileItem.id)), false);
  } finally {
    await stopChild(server.child);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
