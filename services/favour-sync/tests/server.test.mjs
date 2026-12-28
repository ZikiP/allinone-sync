// 服务端数据安全自测：node --test tests/server.test.mjs
//
// 每个用例在临时数据目录里拉起一个真实服务进程，
// 覆盖：写前备份、拒空覆盖、损坏恢复、设备 tombstone、目录黑名单、异常不崩。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'server.mjs');
const PROJECT_DIR = path.join(HERE, '..');
const TOKEN = 'test-token';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'favour-sync-test-'));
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

async function launch(dataDir, extraEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      FAVOUR_SYNC_DIR: dataDir,
      FAVOUR_TOKEN: TOKEN,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.status === 200) return { child, base, log: () => log };
    } catch {
      // 还没监听，继续等
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error(`server did not start:\n${log}`);
}

function stop(server) {
  server.child.kill();
}

async function api(base, method, urlPath, body) {
  const response = await fetch(base + urlPath, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    // 非 JSON 响应
  }
  return { status: response.status, data };
}

function rawGet(base, rawPath) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: url.hostname,
        port: url.port,
        path: rawPath,
        method: 'GET',
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
      (response) => {
        let body = '';
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body }));
      },
    );
    request.on('error', reject);
    request.end();
  });
}

const item = (id, url) => ({ id, url, title: `item ${id}` });

const DEVICE_A = 'aabbccdd11223344';
const DEVICE_B = 'aabbccdd55667788';

test('快照写入留备份；空列表覆盖被拒绝，显式确认才放行', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  try {
    const first = await api(server.base, 'PUT', '/api/items', { items: [item('1', 'https://a.example/1')] });
    assert.equal(first.status, 200);
    const second = await api(server.base, 'PUT', '/api/items', {
      items: [item('1', 'https://a.example/1'), item('2', 'https://a.example/2')],
    });
    assert.equal(second.status, 200);
    const backups = fs.readdirSync(path.join(dataDir, 'backups'));
    assert.ok(backups.length >= 1, '第二次写入应留下备份');

    const empty = await api(server.base, 'PUT', '/api/items', { items: [] });
    assert.equal(empty.status, 409);
    const kept = await api(server.base, 'GET', '/api/items');
    assert.equal(kept.data.items.length, 2, '拒绝后数据不变');

    const confirmed = await api(server.base, 'PUT', '/api/items', { items: [], allowEmpty: true });
    assert.equal(confirmed.status, 200);
    assert.match(confirmed.data.preClearBackup || '', /^items-before-clear-\d+\.json$/);
    const preClearPath = path.join(dataDir, 'backups', confirmed.data.preClearBackup);
    assert.ok(fs.existsSync(preClearPath), '确认清空应保留清空前快照备份');
    const preClear = JSON.parse(fs.readFileSync(preClearPath, 'utf8'));
    assert.equal(preClear.items.length, 2);
    const cleared = await api(server.base, 'GET', '/api/items');
    assert.equal(cleared.data.items.length, 0);
  } finally {
    stop(server);
  }
});

test('备份滚动保留，不会无限堆积', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  try {
    for (let i = 0; i < 14; i += 1) {
      const result = await api(server.base, 'PUT', '/api/items', { items: [item(String(i), `https://a.example/${i}`)] });
      assert.equal(result.status, 200);
    }
    const backups = fs.readdirSync(path.join(dataDir, 'backups'));
    assert.ok(backups.length <= 10, `备份数量应不超过 10，实际 ${backups.length}`);
    assert.ok(backups.length >= 1);
  } finally {
    stop(server);
  }
});

test('items.json 损坏时从备份恢复，而不是静默清空', async () => {
  const dataDir = tempDir();
  let server = await launch(dataDir);
  try {
    await api(server.base, 'PUT', '/api/items', { items: [item('1', 'https://a.example/1')] });
    await api(server.base, 'PUT', '/api/items', {
      items: [item('1', 'https://a.example/1'), item('2', 'https://a.example/2')],
    });
  } finally {
    stop(server);
  }
  // 等进程退出再动文件，避免 Windows 文件占用
  await new Promise((resolve) => setTimeout(resolve, 300));
  fs.writeFileSync(path.join(dataDir, 'items.json'), '{corrupted', 'utf8');

  server = await launch(dataDir);
  try {
    const result = await api(server.base, 'GET', '/api/items');
    assert.equal(result.status, 200);
    assert.equal(result.data.items.length, 1, '应恢复到最近一份有效备份（第一次写入）');
    assert.equal(result.data.items[0].id, '1');
    assert.ok(server.log().includes('[recovery]'), '日志应记录恢复事件');
  } finally {
    stop(server);
  }
});

test('损坏且无备份时锁住读写，保住损坏现场', async () => {
  const dataDir = tempDir();
  fs.writeFileSync(path.join(dataDir, 'items.json'), '{corrupted', 'utf8');
  const server = await launch(dataDir);
  try {
    const health = await api(server.base, 'GET', '/api/health');
    assert.equal(health.data.ok, false);
    const read = await api(server.base, 'GET', '/api/items');
    assert.equal(read.status, 503);
    const write = await api(server.base, 'PUT', '/api/items', { items: [item('1', 'https://a.example/1')] });
    assert.equal(write.status, 503);
    assert.equal(fs.readFileSync(path.join(dataDir, 'items.json'), 'utf8'), '{corrupted');
  } finally {
    stop(server);
  }
});

test('删除的设备不会被同步重建；重启后 tombstone 仍在；可恢复', async () => {
  const dataDir = tempDir();
  let server = await launch(dataDir);
  const profileBody = { label: 'phone', schemaVersion: 1, settings: { player: { defaultSpeed: 1.5 } } };
  try {
    assert.equal((await api(server.base, 'PUT', `/api/profiles/${DEVICE_A}`, profileBody)).status, 200);
    assert.equal((await api(server.base, 'DELETE', `/api/profiles/${DEVICE_A}`)).status, 200);

    const list = await api(server.base, 'GET', '/api/profiles');
    assert.equal(list.data.profiles.length, 0);
    assert.equal(list.data.deleted.length, 1);
    assert.equal(list.data.deleted[0].deviceId, DEVICE_A);

    const recreate = await api(server.base, 'PUT', `/api/profiles/${DEVICE_A}`, profileBody);
    assert.equal(recreate.status, 410, 'App 重新上传应被 tombstone 挡住');
  } finally {
    stop(server);
  }
  await new Promise((resolve) => setTimeout(resolve, 300));

  server = await launch(dataDir);
  try {
    const recreate = await api(server.base, 'PUT', `/api/profiles/${DEVICE_A}`, profileBody);
    assert.equal(recreate.status, 410, '重启后 tombstone 仍然生效');

    // 复制到已删除的设备同样被挡
    assert.equal((await api(server.base, 'PUT', `/api/profiles/${DEVICE_B}`, profileBody)).status, 200);
    const copy = await api(server.base, 'POST', `/api/profiles/${DEVICE_B}/copy`, { targetDeviceId: DEVICE_A });
    assert.equal(copy.status, 410);

    const revive = await api(server.base, 'POST', `/api/profiles/${DEVICE_A}/revive`);
    assert.equal(revive.status, 200);
    assert.equal((await api(server.base, 'PUT', `/api/profiles/${DEVICE_A}`, profileBody)).status, 200);
    const list = await api(server.base, 'GET', '/api/profiles');
    assert.equal(list.data.deleted.length, 0);
    assert.equal(list.data.profiles.length, 2);
  } finally {
    stop(server);
  }
});

test('数据目录不能设进公开静态目录', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  try {
    const inside = path.join(PROJECT_DIR, 'public', 'steal');
    const result = await api(server.base, 'PUT', '/api/storage', { profilesDir: inside });
    assert.equal(result.status, 400);
    const exact = await api(server.base, 'PUT', '/api/storage', { profilesDir: path.join(PROJECT_DIR, 'public') });
    assert.equal(exact.status, 400);
  } finally {
    stop(server);
  }
});

test('路径穿越拿不到令牌；坏编码返回 400 而不是崩掉服务', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  try {
    const traversal = await rawGet(server.base, '/../data/token.txt');
    assert.notEqual(traversal.status, 200);
    assert.ok(!traversal.body.includes(TOKEN));

    const badEncoding = await rawGet(server.base, '/api/profiles/%E0%A4%A');
    assert.equal(badEncoding.status, 400);

    const health = await api(server.base, 'GET', '/api/health');
    assert.equal(health.status, 200, '异常请求之后服务仍然活着');
    assert.equal(health.data.ok, true);
  } finally {
    stop(server);
  }
});

test('高光：写入、读取、清单与时间戳裁决', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  const key = 'a'.repeat(24);
  try {
    const missing = await api(server.base, 'GET', `/api/highlights/${key}`);
    assert.equal(missing.status, 404);

    const put = await api(server.base, 'PUT', `/api/highlights/${key}`, {
      at: 134.567,
      clientUpdatedAt: 1000,
    });
    assert.equal(put.status, 200);
    assert.equal(put.data.at, 134.57);

    const read = await api(server.base, 'GET', `/api/highlights/${key}`);
    assert.equal(read.status, 200);
    assert.equal(read.data.at, 134.57);
    assert.equal(read.data.clientUpdatedAt, 1000);

    const list = await api(server.base, 'GET', '/api/highlights');
    assert.equal(list.status, 200);
    assert.equal(list.data.highlights.length, 1);

    // 旧设备拿早一点的时间来覆盖，应该被跳过
    const stale = await api(server.base, 'PUT', `/api/highlights/${key}`, {
      at: 5,
      clientUpdatedAt: 500,
    });
    assert.equal(stale.data.skipped, true);
    const afterStale = await api(server.base, 'GET', `/api/highlights/${key}`);
    assert.equal(afterStale.data.at, 134.57);

    // at=0 是删除标记，用更新的时间就能盖掉
    const removed = await api(server.base, 'PUT', `/api/highlights/${key}`, {
      at: 0,
      clientUpdatedAt: 2000,
    });
    assert.equal(removed.data.at, 0);
    const afterRemove = await api(server.base, 'GET', `/api/highlights/${key}`);
    assert.equal(afterRemove.data.at, 0);
  } finally {
    stop(server);
  }
});

test('收藏局部更新：按 id 只改 favorite，其它字段与其它条目不变', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  try {
    const seeded = await api(server.base, 'PUT', '/api/items', {
      items: [
        { ...item('1', 'https://a.example/1'), title: '第一条', favorite: false, tags: ['tag'] },
        { ...item('2', 'https://a.example/2'), title: '第二条', favorite: false },
      ],
    });
    assert.equal(seeded.status, 200);

    const patched = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: '1',
      favorite: true,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.favorite, true);

    const kept = await api(server.base, 'GET', '/api/items');
    const a = kept.data.items.find((entry) => entry.id === '1');
    const b = kept.data.items.find((entry) => entry.id === '2');
    assert.equal(a.favorite, true);
    assert.equal(a.title, '第一条');
    assert.deepEqual(a.tags, ['tag']);
    assert.equal(b.favorite, false);

    // 不存在 / 参数非法 / 干净模式
    const missing = await api(server.base, 'PATCH', '/api/items/favorite', { id: 'nope', favorite: true });
    assert.equal(missing.status, 404);
    const bad = await api(server.base, 'PATCH', '/api/items/favorite', { id: '1', favorite: 'yes' });
    assert.equal(bad.status, 400);
    await api(server.base, 'PUT', '/api/privacy', { cleanMode: true });
    const clean = await api(server.base, 'PATCH', '/api/items/favorite', { id: '2', favorite: true });
    assert.equal(clean.status, 403);
  } finally {
    stop(server);
  }
});

test('播放次数：PATCH 原子累加，全量 PUT 不覆盖已有计数', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  try {
    const seeded = await api(server.base, 'PUT', '/api/items', {
      items: [
        { ...item('1', 'https://a.example/1'), title: '第一条' },
        { ...item('2', 'https://a.example/2'), title: '第二条' },
      ],
    });
    assert.equal(seeded.status, 200);

    const first = await api(server.base, 'PATCH', '/api/items/open-count', { id: '1', delta: 1 });
    assert.equal(first.status, 200);
    assert.equal(first.data.openCount, 1);
    const second = await api(server.base, 'PATCH', '/api/items/open-count', { id: '1', delta: 1 });
    assert.equal(second.data.openCount, 2);

    // 扩展推全量快照（本地还是旧的 openCount=0），服务端应保留 2
    const full = await api(server.base, 'PUT', '/api/items', {
      items: [
        { ...item('1', 'https://a.example/1'), title: '第一条', openCount: 0 },
        { ...item('2', 'https://a.example/2'), title: '第二条' },
      ],
    });
    assert.equal(full.status, 200);
    const kept = await api(server.base, 'GET', '/api/items');
    assert.equal(kept.data.items.find((entry) => entry.id === '1').openCount, 2);
    assert.equal(kept.data.items.find((entry) => entry.id === '2').openCount, 0);

    // 新条目可以带初始计数
    const added = await api(server.base, 'PUT', '/api/items', {
      items: [
        { ...item('1', 'https://a.example/1'), title: '第一条', openCount: 99 },
        { ...item('3', 'https://a.example/3'), title: '第三条', openCount: 7 },
      ],
    });
    assert.equal(added.status, 200);
    const after = await api(server.base, 'GET', '/api/items');
    assert.equal(after.data.items.find((entry) => entry.id === '1').openCount, 2);
    assert.equal(after.data.items.find((entry) => entry.id === '3').openCount, 7);

    const missing = await api(server.base, 'PATCH', '/api/items/open-count', { id: 'nope', delta: 1 });
    assert.equal(missing.status, 404);
    const bad = await api(server.base, 'PATCH', '/api/items/open-count', { id: '1', delta: 0 });
    assert.equal(bad.status, 400);
    await api(server.base, 'PUT', '/api/privacy', { cleanMode: true });
    const clean = await api(server.base, 'PATCH', '/api/items/open-count', { id: '1', delta: 1 });
    assert.equal(clean.status, 403);
  } finally {
    stop(server);
  }
});

test('高光：非法 key 返回 400，干净模式不读写', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  try {
    const bad = await api(server.base, 'PUT', '/api/highlights/not-a-key', {
      at: 10,
      clientUpdatedAt: 1,
    });
    assert.equal(bad.status, 400);

    const privacy = await api(server.base, 'PUT', '/api/privacy', { cleanMode: true });
    assert.equal(privacy.status, 200);
    const list = await api(server.base, 'GET', '/api/highlights');
    assert.deepEqual(list.data.highlights, []);
    const put = await api(server.base, 'PUT', `/api/highlights/${'b'.repeat(24)}`, {
      at: 10,
      clientUpdatedAt: 1,
    });
    assert.equal(put.status, 403);
  } finally {
    stop(server);
  }
});

test('续播进度：写入、读取、清单与时间戳裁决', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  try {
    const key = 'a'.repeat(24);
    const missing = await api(server.base, 'GET', `/api/progress/${key}`);
    assert.equal(missing.status, 404);

    const put = await api(server.base, 'PUT', `/api/progress/${key}`, {
      position: 123.456,
      duration: 1400,
      clientUpdatedAt: 1000,
    });
    assert.equal(put.status, 200);
    assert.equal(put.data.position, 123.46);
    assert.equal(put.data.duration, 1400);

    const read = await api(server.base, 'GET', `/api/progress/${key}`);
    assert.equal(read.status, 200);
    assert.equal(read.data.position, 123.46);
    assert.equal(read.data.clientUpdatedAt, 1000);

    const list = await api(server.base, 'GET', '/api/progress');
    assert.equal(list.data.progress.length, 1);
    assert.equal(list.data.progress[0].key, key);

    // 早一点的时间戳覆盖不了
    const stale = await api(server.base, 'PUT', `/api/progress/${key}`, {
      position: 10,
      duration: 1400,
      clientUpdatedAt: 500,
    });
    assert.equal(stale.data.skipped, true);
    const afterStale = await api(server.base, 'GET', `/api/progress/${key}`);
    assert.equal(afterStale.data.position, 123.46);

    // 更新的时间戳胜出；position=0 表示从头播/看完
    const cleared = await api(server.base, 'PUT', `/api/progress/${key}`, {
      position: 0,
      duration: 1400,
      clientUpdatedAt: 2000,
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.position, 0);
    const afterClear = await api(server.base, 'GET', `/api/progress/${key}`);
    assert.equal(afterClear.data.position, 0);
    assert.equal(afterClear.data.clientUpdatedAt, 2000);
  } finally {
    stop(server);
  }
});

test('续播进度：非法参数返回 400，干净模式不读写', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  try {
    const badKey = await api(server.base, 'PUT', '/api/progress/not-a-key', {
      position: 1,
      duration: 10,
    });
    assert.equal(badKey.status, 400);

    const key = 'b'.repeat(24);
    const badPosition = await api(server.base, 'PUT', `/api/progress/${key}`, {
      position: -1,
      duration: 10,
    });
    assert.equal(badPosition.status, 400);
    const badDuration = await api(server.base, 'PUT', `/api/progress/${key}`, {
      position: 1,
      duration: -5,
    });
    assert.equal(badDuration.status, 400);

    await api(server.base, 'PUT', '/api/privacy', { cleanMode: true });
    const list = await api(server.base, 'GET', '/api/progress');
    assert.deepEqual(list.data.progress, []);
    const get = await api(server.base, 'GET', `/api/progress/${key}`);
    assert.equal(get.status, 404);
    const put = await api(server.base, 'PUT', `/api/progress/${key}`, {
      position: 10,
      duration: 100,
    });
    assert.equal(put.status, 403);
  } finally {
    stop(server);
  }
});

test('干净模式：所有用户数据写入接口统一拒绝，已有数据完整保留，关闭后恢复', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  const SUB_KEY = 'c'.repeat(24);
  const HL_KEY = 'd'.repeat(24);
  const PG_KEY = 'e'.repeat(24);
  const profileBody = { label: 'phone', schemaVersion: 1, settings: { player: { defaultSpeed: 1.5 } } };
  const subtitleBody = {
    name: 'a.srt',
    text: '1\n00:00:01,000 --> 00:00:02,000\n原字幕',
    clientUpdatedAt: 100,
  };
  try {
    assert.equal(
      (await api(server.base, 'PUT', '/api/items', {
        items: [{ ...item('1', 'https://a.example/1'), title: '原条目', favorite: false }],
      })).status,
      200,
    );
    assert.equal((await api(server.base, 'PUT', `/api/profiles/${DEVICE_A}`, profileBody)).status, 200);
    assert.equal((await api(server.base, 'PUT', `/api/subtitles/${SUB_KEY}`, subtitleBody)).status, 200);
    assert.equal(
      (await api(server.base, 'PUT', `/api/highlights/${HL_KEY}`, { at: 12.5, clientUpdatedAt: 100 })).status,
      200,
    );
    assert.equal(
      (await api(server.base, 'PUT', `/api/progress/${PG_KEY}`, {
        position: 5,
        duration: 100,
        clientUpdatedAt: 100,
      })).status,
      200,
    );

    const enabled = await api(server.base, 'PUT', '/api/privacy', { cleanMode: true });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.data.cleanMode, true);
    assert.equal((await api(server.base, 'GET', '/api/privacy')).data.cleanMode, true);

    const denied = (result, label) => {
      assert.equal(result.status, 403, `${label} 应返回 403`);
      assert.equal(result.data?.code, 'clean_mode', `${label} 应返回统一错误码`);
      assert.equal(result.data?.cleanMode, true, `${label} 应携带 cleanMode:true`);
    };

    denied(
      await api(server.base, 'PUT', '/api/items', {
        items: [{ ...item('2', 'https://a.example/2'), title: '覆盖尝试' }],
      }),
      'PUT /api/items',
    );
    denied(
      await api(server.base, 'PATCH', '/api/items/favorite', { id: '1', favorite: true }),
      'PATCH /api/items/favorite',
    );
    denied(
      await api(server.base, 'PATCH', '/api/items/open-count', { id: '1', delta: 3 }),
      'PATCH /api/items/open-count',
    );
    denied(
      await api(server.base, 'PUT', `/api/profiles/${DEVICE_A}`, {
        ...profileBody,
        settings: { player: { defaultSpeed: 2.0 } },
      }),
      'PUT /api/profiles/:id',
    );
    denied(
      await api(server.base, 'PATCH', `/api/profiles/${DEVICE_A}`, { customLabel: '改名尝试' }),
      'PATCH /api/profiles/:id',
    );
    denied(
      await api(server.base, 'DELETE', `/api/profiles/${DEVICE_A}`),
      'DELETE /api/profiles/:id',
    );
    denied(
      await api(server.base, 'POST', `/api/profiles/${DEVICE_A}/copy`, { targetDeviceId: DEVICE_B }),
      'POST /api/profiles/:id/copy',
    );
    denied(await api(server.base, 'POST', `/api/profiles/${DEVICE_A}/revive`), 'POST /api/profiles/:id/revive');
    denied(
      await api(server.base, 'PUT', `/api/highlights/${HL_KEY}`, { at: 99, clientUpdatedAt: 200 }),
      'PUT /api/highlights/:key',
    );
    denied(
      await api(server.base, 'PUT', `/api/progress/${PG_KEY}`, {
        position: 50,
        duration: 100,
        clientUpdatedAt: 200,
      }),
      'PUT /api/progress/:key',
    );
    denied(
      await api(server.base, 'PUT', `/api/subtitles/${SUB_KEY}`, {
        name: 'b.srt',
        text: '覆盖尝试',
        clientUpdatedAt: 200,
      }),
      'PUT /api/subtitles/:key',
    );
    denied(
      await api(server.base, 'DELETE', `/api/subtitles/${SUB_KEY}`),
      'DELETE /api/subtitles/:key',
    );

    // 读取端同样看不到数据（既有行为），且拒绝写入不能留下任何痕迹
    assert.equal((await api(server.base, 'GET', '/api/items')).data.items.length, 0);
    assert.deepEqual((await api(server.base, 'GET', '/api/profiles')).data, { profiles: [], deleted: [] });
    assert.equal((await api(server.base, 'GET', `/api/profiles/${DEVICE_A}`)).status, 404);
    assert.deepEqual((await api(server.base, 'GET', '/api/highlights')).data.highlights, []);
    assert.deepEqual((await api(server.base, 'GET', '/api/progress')).data.progress, []);
    assert.deepEqual((await api(server.base, 'GET', '/api/subtitles')).data.subtitles, []);
    assert.equal((await api(server.base, 'GET', `/api/highlights/${HL_KEY}`)).status, 404);
    assert.equal((await api(server.base, 'GET', `/api/progress/${PG_KEY}`)).status, 404);
    assert.equal((await api(server.base, 'GET', `/api/subtitles/${SUB_KEY}`)).status, 404);

    const disabled = await api(server.base, 'PUT', '/api/privacy', { cleanMode: false });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.data.cleanMode, false);

    // 关闭后原有数据一条不少、字段未被覆盖
    const items = await api(server.base, 'GET', '/api/items');
    assert.equal(items.data.items.length, 1);
    assert.equal(items.data.items[0].title, '原条目');
    assert.equal(items.data.items[0].favorite, false);
    assert.equal(items.data.items[0].openCount || 0, 0);
    const profile = await api(server.base, 'GET', `/api/profiles/${DEVICE_A}`);
    assert.equal(profile.status, 200);
    assert.equal(profile.data.settings.player.defaultSpeed, 1.5);
    assert.equal(profile.data.customLabel, '');
    const subtitle = await api(server.base, 'GET', `/api/subtitles/${SUB_KEY}`);
    assert.equal(subtitle.status, 200);
    assert.equal(subtitle.data.name, 'a.srt');
    assert.match(subtitle.data.text, /原字幕/);
    assert.equal((await api(server.base, 'GET', `/api/highlights/${HL_KEY}`)).data.at, 12.5);
    assert.equal((await api(server.base, 'GET', `/api/progress/${PG_KEY}`)).data.position, 5);

    // 关闭后写接口恢复正常
    assert.equal(
      (await api(server.base, 'PUT', '/api/items', {
        items: [{ ...item('1', 'https://a.example/1'), title: '恢复后写入', favorite: false }],
      })).status,
      200,
    );
    assert.equal(
      (await api(server.base, 'PATCH', '/api/items/favorite', { id: '1', favorite: true })).status,
      200,
    );
    assert.equal(
      (await api(server.base, 'PATCH', `/api/profiles/${DEVICE_A}`, { customLabel: '恢复后改名' })).status,
      200,
    );
    assert.equal(
      (await api(server.base, 'PUT', `/api/subtitles/${SUB_KEY}`, {
        name: 'c.srt',
        text: '恢复后字幕',
        clientUpdatedAt: 300,
      })).status,
      200,
    );
    assert.equal((await api(server.base, 'DELETE', `/api/subtitles/${SUB_KEY}`)).status, 200);
    assert.equal((await api(server.base, 'DELETE', `/api/profiles/${DEVICE_A}`)).status, 200);
  } finally {
    stop(server);
  }
});

test('最爱权威：完整快照不覆盖服务端已确认的最爱，局部接口按时间戳裁决', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  try {
    assert.equal(
      (await api(server.base, 'PUT', '/api/items', {
        items: [
          { ...item('1', 'https://a.example/1'), title: '条目一', favorite: false },
          { ...item('2', 'https://a.example/2'), title: '条目二', favorite: true },
        ],
      })).status,
      200,
    );

    // 手机改 2 号取消最爱，时间 2000
    const phoneChange = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: '2',
      favorite: false,
      clientUpdatedAt: 2000,
    });
    assert.equal(phoneChange.status, 200);
    assert.equal(phoneChange.data.favorite, false);
    assert.equal(phoneChange.data.favoriteUpdatedAt, 2000);

    // 浏览器改 1 号加入最爱，时间 1500
    const browserChange = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: '1',
      favorite: true,
      clientUpdatedAt: 1500,
    });
    assert.equal(browserChange.status, 200);
    assert.equal(browserChange.data.favorite, true);
    assert.equal(browserChange.data.favoriteUpdatedAt, 1500);

    // 浏览器带着旧最爱状态推完整快照：已有条目的最爱必须保留服务端权威值，
    // 其它字段照常更新；新条目允许带初始最爱
    const full = await api(server.base, 'PUT', '/api/items', {
      items: [
        { ...item('1', 'https://a.example/1'), title: '条目一改', favorite: false },
        { ...item('2', 'https://a.example/2'), title: '条目二改', favorite: true, openCount: 0 },
        { ...item('3', 'https://a.example/3'), title: '新条目', favorite: true },
      ],
    });
    assert.equal(full.status, 200);
    const afterFull = await api(server.base, 'GET', '/api/items');
    const one = afterFull.data.items.find((entry) => entry.id === '1');
    const two = afterFull.data.items.find((entry) => entry.id === '2');
    const three = afterFull.data.items.find((entry) => entry.id === '3');
    assert.equal(one.favorite, true, '已有条目的最爱不被旧快照覆盖');
    assert.equal(one.favoriteUpdatedAt, 1500);
    assert.equal(one.title, '条目一改', '其它字段仍随全量快照更新');
    assert.equal(two.favorite, false, '手机刚改的最爱不被旧快照覆盖');
    assert.equal(two.favoriteUpdatedAt, 2000);
    assert.equal(two.title, '条目二改');
    assert.equal(three.favorite, true, '新条目可以使用初始最爱');
    assert.equal(three.favoriteUpdatedAt, 0);

    // 更旧时间戳的局部修改必须跳过，并返回服务端当前权威值
    const stale = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: '2',
      favorite: true,
      clientUpdatedAt: 1000,
    });
    assert.equal(stale.status, 200);
    assert.equal(stale.data.skipped, true);
    assert.equal(stale.data.favorite, false);
    assert.equal(stale.data.favoriteUpdatedAt, 2000);

    // 相同时间戳重试幂等，不改变数据
    const retry = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: '2',
      favorite: false,
      clientUpdatedAt: 2000,
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.favorite, false);
    assert.equal(retry.data.favoriteUpdatedAt, 2000);

    // 更新时间戳更大的修改胜出，并可被后续完整快照保留
    const newer = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: '2',
      favorite: true,
      clientUpdatedAt: 3000,
    });
    assert.equal(newer.status, 200);
    assert.equal(newer.data.favorite, true);
    assert.equal(newer.data.favoriteUpdatedAt, 3000);
    await api(server.base, 'PUT', '/api/items', {
      items: [
        { ...item('1', 'https://a.example/1'), title: '条目一改', favorite: false },
        { ...item('2', 'https://a.example/2'), title: '条目二改', favorite: false },
      ],
    });
    const final = await api(server.base, 'GET', '/api/items');
    const finalTwo = final.data.items.find((entry) => entry.id === '2');
    assert.equal(finalTwo.favorite, true);
    assert.equal(finalTwo.favoriteUpdatedAt, 3000);

    // 旧客户端不带时间戳的局部修改仍可生效（按服务端接收时间裁决）
    const legacy = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: '1',
      favorite: false,
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.data.favorite, false);
    assert.ok(legacy.data.favoriteUpdatedAt > 1500);

    // 浏览器扩展走 PATCH 需要 CORS 预检放行 PATCH
    const preflight = await fetch(`${server.base}/api/items/favorite`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'chrome-extension://example',
        'Access-Control-Request-Method': 'PATCH',
        'Access-Control-Request-Headers': 'authorization,content-type',
      },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-methods') || '', /PATCH/);
  } finally {
    stop(server);
  }
});

test('共享字幕墓碑：逻辑删除、旧设备上传不复活、恢复需更新版本', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  const KEY = 'a'.repeat(24);
  try {
    const seeded = await api(server.base, 'PUT', `/api/subtitles/${KEY}`, {
      name: 'a.srt',
      text: '1\n00:00:01,000 --> 00:00:02,000\n原字幕',
      style: { offset: 100 },
      clientUpdatedAt: 1000,
    });
    assert.equal(seeded.status, 200);
    let list = await api(server.base, 'GET', '/api/subtitles');
    let entry = list.data.subtitles.find((row) => row.key === KEY);
    assert.equal(entry.deleted, false);
    assert.equal(entry.textLen > 0, true);

    // 逻辑删除：文件保留为墓碑，保存删除时间与修改版本
    const removed = await api(server.base, 'DELETE', `/api/subtitles/${KEY}`, {
      clientUpdatedAt: 2000,
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.data.deleted, true);
    assert.equal(removed.data.clientUpdatedAt, 2000);
    assert.ok(removed.data.deletedAt > 0, '应保存删除时间戳');
    assert.ok(
      fs.existsSync(path.join(dataDir, 'subtitles', `${KEY}.json`)),
      '删除不应直接 unlink 文件',
    );

    const detail = await api(server.base, 'GET', `/api/subtitles/${KEY}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.data.deleted, true);
    assert.equal(detail.data.clientUpdatedAt, 2000);
    assert.ok(detail.data.deletedAt > 0);
    assert.ok(!detail.data.text, '墓碑不再返回正文');

    list = await api(server.base, 'GET', '/api/subtitles');
    entry = list.data.subtitles.find((row) => row.key === KEY);
    assert.equal(entry.deleted, true);
    assert.equal(entry.clientUpdatedAt, 2000);
    assert.equal(entry.deletedAt, removed.data.deletedAt);
    assert.equal(entry.textLen, 0);

    // 旧设备离线重连：带旧版本或完全不带版本上传，都不能让已删除字幕复活
    const staleWithStamp = await api(server.base, 'PUT', `/api/subtitles/${KEY}`, {
      name: 'a.srt',
      text: '旧设备字幕',
      clientUpdatedAt: 1500,
    });
    assert.equal(staleWithStamp.status, 200);
    assert.equal(staleWithStamp.data.skipped, true);
    assert.equal(staleWithStamp.data.deleted, true);
    assert.equal(staleWithStamp.data.clientUpdatedAt, 2000);

    const staleNoStamp = await api(server.base, 'PUT', `/api/subtitles/${KEY}`, {
      name: 'a.srt',
      text: '没版本号的旧设备字幕',
    });
    assert.equal(staleNoStamp.status, 200);
    assert.equal(staleNoStamp.data.skipped, true);
    assert.equal(staleNoStamp.data.deleted, true);
    const stillDeleted = await api(server.base, 'GET', `/api/subtitles/${KEY}`);
    assert.equal(stillDeleted.data.deleted, true);
    assert.ok(!stillDeleted.data.text);

    // 明确恢复：带更新的修改版本可以重新创建字幕
    const restored = await api(server.base, 'PUT', `/api/subtitles/${KEY}`, {
      name: 'restored.srt',
      text: '恢复后的字幕',
      clientUpdatedAt: 3000,
    });
    assert.equal(restored.status, 200);
    assert.notEqual(restored.data.skipped, true);
    assert.equal(restored.data.deleted, false);
    const afterRestore = await api(server.base, 'GET', `/api/subtitles/${KEY}`);
    assert.notEqual(afterRestore.data.deleted, true);
    assert.equal(afterRestore.data.name, 'restored.srt');
    assert.match(afterRestore.data.text, /恢复后的字幕/);

    // 恢复后旧的删除版本不能把新字幕删掉
    const staleDelete = await api(server.base, 'DELETE', `/api/subtitles/${KEY}`, {
      clientUpdatedAt: 2500,
    });
    assert.equal(staleDelete.status, 200);
    assert.equal(staleDelete.data.skipped, true);
    assert.equal(staleDelete.data.deleted, false);
    const kept = await api(server.base, 'GET', `/api/subtitles/${KEY}`);
    assert.match(kept.data.text, /恢复后的字幕/);

    // query 参数同样支持删除版本；重复删除同版本幂等且保留原删除时间
    const deletedAgain = await api(
      server.base,
      'DELETE',
      `/api/subtitles/${KEY}?clientUpdatedAt=4000`,
    );
    assert.equal(deletedAgain.status, 200);
    assert.equal(deletedAgain.data.deleted, true);
    assert.equal(deletedAgain.data.clientUpdatedAt, 4000);
    const repeat = await api(server.base, 'DELETE', `/api/subtitles/${KEY}?clientUpdatedAt=4000`);
    assert.equal(repeat.data.skipped, true);
    assert.equal(repeat.data.deleted, true);
    assert.equal(repeat.data.deletedAt, deletedAgain.data.deletedAt);

    // 从未上传过的 key 删除也会留下墓碑，防止之后旧设备重新上传
    const unknownKey = 'b'.repeat(24);
    const unknownDelete = await api(server.base, 'DELETE', `/api/subtitles/${unknownKey}`, {
      clientUpdatedAt: 5000,
    });
    assert.equal(unknownDelete.status, 200);
    assert.equal(unknownDelete.data.deleted, true);
    const unknownStale = await api(server.base, 'PUT', `/api/subtitles/${unknownKey}`, {
      name: 'old.srt',
      text: '旧设备重新上传',
    });
    assert.equal(unknownStale.data.skipped, true);
    assert.equal(unknownStale.data.deleted, true);
  } finally {
    stop(server);
  }
});

test('统一修订号：完整快照乐观并发、冲突返回 409 且不覆盖', async () => {
  const dataDir = tempDir();
  let server = await launch(dataDir);
  try {
    const fresh = await api(server.base, 'GET', '/api/items');
    assert.equal(fresh.data.revision, 0);

    const first = await api(server.base, 'PUT', '/api/items', {
      baseRevision: 0,
      items: [{ ...item('1', 'https://a.example/1'), title: '设备A版本' }],
    });
    assert.equal(first.status, 200);
    assert.ok(first.data.revision > 0, '服务器应生成单调递增修订号');
    const rev1 = first.data.revision;
    assert.equal((await api(server.base, 'GET', '/api/items')).data.revision, rev1);

    const second = await api(server.base, 'PUT', '/api/items', {
      baseRevision: rev1,
      items: [{ ...item('1', 'https://a.example/1'), title: '设备B版本' }],
    });
    assert.equal(second.status, 200);
    const rev2 = second.data.revision;
    assert.ok(rev2 > rev1);

    // 旧设备带着过期修订号提交，即使本地更新时间更“新”也不能覆盖
    const stale = await api(server.base, 'PUT', '/api/items', {
      baseRevision: rev1,
      items: [{ ...item('1', 'https://a.example/1'), title: '旧设备覆盖尝试', updatedAt: Date.now() + 999999 }],
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'revision_conflict');
    assert.equal(stale.data.conflict, true);
    assert.equal(stale.data.datatype, 'snapshot');
    assert.equal(stale.data.revision, rev2);
    const kept = await api(server.base, 'GET', '/api/items');
    assert.equal(kept.data.items[0].title, '设备B版本');
    assert.equal(kept.data.revision, rev2);

    // 旧客户端不带 baseRevision 仍兼容，但服务器仍会推进修订号
    const legacy = await api(server.base, 'PUT', '/api/items', {
      items: [{ ...item('1', 'https://a.example/1'), title: '旧客户端兼容写入' }],
    });
    assert.equal(legacy.status, 200);
    assert.ok(legacy.data.revision > rev2);
    const rev3 = legacy.data.revision;

    // 非法 baseRevision 明确报错
    const bad = await api(server.base, 'PUT', '/api/items', { baseRevision: 'abc', items: [] });
    assert.equal(bad.status, 400);
  } finally {
    stop(server);
  }
  await new Promise((resolve) => setTimeout(resolve, 300));

  server = await launch(dataDir);
  try {
    const persisted = await api(server.base, 'GET', '/api/items');
    assert.ok(persisted.data.revision >= 3, '修订号应跨重启持久化');
    const staleAfterRestart = await api(server.base, 'PUT', '/api/items', {
      baseRevision: persisted.data.revision - 1,
      items: [{ ...item('1', 'https://a.example/1'), title: '重启后旧版本' }],
    });
    assert.equal(staleAfterRestart.status, 409);
    assert.equal(staleAfterRestart.data.code, 'revision_conflict');
    const okAfterRestart = await api(server.base, 'PUT', '/api/items', {
      baseRevision: persisted.data.revision,
      items: [{ ...item('1', 'https://a.example/1'), title: '重启后新版本' }],
    });
    assert.equal(okAfterRestart.status, 200);
    assert.ok(okAfterRestart.data.revision > persisted.data.revision);
  } finally {
    stop(server);
  }
});

test('统一修订号：字段/记录级冲突不依赖客户端系统时间', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  const SUB_KEY = 'c'.repeat(24);
  const HL_KEY = 'd'.repeat(24);
  const PG_KEY = 'e'.repeat(24);
  try {
    await api(server.base, 'PUT', '/api/items', {
      baseRevision: 0,
      items: [{ ...item('1', 'https://a.example/1'), favorite: false }],
    });

    // 最爱：基于修订号 0 首次修改成功，旧修订号写入明确 409
    const fav1 = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: '1',
      favorite: true,
      baseRevision: 0,
      clientUpdatedAt: 100,
    });
    assert.equal(fav1.status, 200);
    assert.ok(fav1.data.favoriteRevision > 0);
    const favRev1 = fav1.data.favoriteRevision;
    const favStale = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: '1',
      favorite: false,
      baseRevision: 0,
      clientUpdatedAt: 9999999999999,
    });
    assert.equal(favStale.status, 409);
    assert.equal(favStale.data.code, 'revision_conflict');
    assert.equal(favStale.data.datatype, 'favorite');
    assert.equal(favStale.data.favorite, true);
    assert.equal(favStale.data.favoriteRevision, favRev1);
    const fav2 = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: '1',
      favorite: false,
      baseRevision: favRev1,
      clientUpdatedAt: 1, // 时间更旧也不影响：修订号匹配即可写入
    });
    assert.equal(fav2.status, 200);
    assert.equal(fav2.data.favorite, false);
    assert.ok(fav2.data.favoriteRevision > favRev1);

    // 字幕：旧修订号 + 更大时间戳不能覆盖；匹配修订号 + 更小时间戳可以写入
    const sub1 = await api(server.base, 'PUT', `/api/subtitles/${SUB_KEY}`, {
      name: 'a.srt',
      text: '版本一',
      clientUpdatedAt: 100,
      baseRevision: 0,
    });
    assert.equal(sub1.status, 200);
    assert.ok(sub1.data.revision > 0);
    const subRev1 = sub1.data.revision;
    const subStale = await api(server.base, 'PUT', `/api/subtitles/${SUB_KEY}`, {
      name: 'a.srt',
      text: '时间戳更大的旧设备',
      clientUpdatedAt: 9999999999999,
      baseRevision: 0,
    });
    assert.equal(subStale.status, 409);
    assert.equal(subStale.data.code, 'revision_conflict');
    assert.equal(subStale.data.datatype, 'subtitle');
    assert.equal(subStale.data.revision, subRev1);
    assert.match((await api(server.base, 'GET', `/api/subtitles/${SUB_KEY}`)).data.text, /版本一/);
    const sub2 = await api(server.base, 'PUT', `/api/subtitles/${SUB_KEY}`, {
      name: 'a.srt',
      text: '版本二',
      clientUpdatedAt: 1,
      baseRevision: subRev1,
    });
    assert.equal(sub2.status, 200);
    assert.ok(sub2.data.revision > subRev1);
    assert.match((await api(server.base, 'GET', `/api/subtitles/${SUB_KEY}`)).data.text, /版本二/);
    const subRev2 = sub2.data.revision;

    const subDeleteStale = await api(server.base, 'DELETE', `/api/subtitles/${SUB_KEY}`, {
      baseRevision: 0,
    });
    assert.equal(subDeleteStale.status, 409);
    assert.equal(subDeleteStale.data.code, 'revision_conflict');
    assert.equal(subDeleteStale.data.datatype, 'subtitle');
    const subDelete = await api(server.base, 'DELETE', `/api/subtitles/${SUB_KEY}`, {
      baseRevision: subRev2,
      clientUpdatedAt: 2,
    });
    assert.equal(subDelete.status, 200);
    assert.equal(subDelete.data.deleted, true);
    assert.ok(subDelete.data.revision > subRev2);
    const list = await api(server.base, 'GET', '/api/subtitles');
    assert.equal(list.data.subtitles.find((row) => row.key === SUB_KEY).revision, subDelete.data.revision);

    // 高光与进度同样支持修订号冲突
    const hl1 = await api(server.base, 'PUT', `/api/highlights/${HL_KEY}`, {
      at: 10,
      clientUpdatedAt: 100,
      baseRevision: 0,
    });
    assert.equal(hl1.status, 200);
    assert.ok(hl1.data.revision > 0);
    const hlRev1 = hl1.data.revision;
    const hlStale = await api(server.base, 'PUT', `/api/highlights/${HL_KEY}`, {
      at: 99,
      clientUpdatedAt: 9999999999999,
      baseRevision: 0,
    });
    assert.equal(hlStale.status, 409);
    assert.equal(hlStale.data.code, 'revision_conflict');
    assert.equal(hlStale.data.datatype, 'highlight');
    assert.equal(hlStale.data.record.at, 10);
    const hl2 = await api(server.base, 'PUT', `/api/highlights/${HL_KEY}`, {
      at: 20,
      clientUpdatedAt: 1,
      baseRevision: hlRev1,
    });
    assert.equal(hl2.status, 200);
    assert.equal(hl2.data.at, 20);
    assert.ok(hl2.data.revision > hlRev1);

    const pg1 = await api(server.base, 'PUT', `/api/progress/${PG_KEY}`, {
      position: 5,
      duration: 100,
      clientUpdatedAt: 100,
      baseRevision: 0,
    });
    assert.equal(pg1.status, 200);
    assert.ok(pg1.data.revision > 0);
    const pgRev1 = pg1.data.revision;
    const pgStale = await api(server.base, 'PUT', `/api/progress/${PG_KEY}`, {
      position: 90,
      duration: 100,
      clientUpdatedAt: 9999999999999,
      baseRevision: 0,
    });
    assert.equal(pgStale.status, 409);
    assert.equal(pgStale.data.code, 'revision_conflict');
    assert.equal(pgStale.data.datatype, 'progress');
    assert.equal(pgStale.data.record.position, 5);
    const pg2 = await api(server.base, 'PUT', `/api/progress/${PG_KEY}`, {
      position: 20,
      duration: 100,
      clientUpdatedAt: 1,
      baseRevision: pgRev1,
    });
    assert.equal(pg2.status, 200);
    assert.equal(pg2.data.position, 20);

    const highlightList = await api(server.base, 'GET', '/api/highlights');
    assert.ok(highlightList.data.highlights[0].revision > 0);
    const progressList = await api(server.base, 'GET', '/api/progress');
    assert.ok(progressList.data.progress[0].revision > 0);
  } finally {
    stop(server);
  }
});

test('干净模式重启后保持开启，数据仍完整且不可写入', async () => {
  const dataDir = tempDir();
  let server = await launch(dataDir);
  const SUB_KEY = 'f'.repeat(24);
  try {
    assert.equal(
      (await api(server.base, 'PUT', '/api/items', {
        items: [{ ...item('1', 'https://a.example/1'), title: '重启保留' }],
      })).status,
      200,
    );
    assert.equal(
      (await api(server.base, 'PUT', `/api/profiles/${DEVICE_A}`, {
        label: 'phone',
        schemaVersion: 1,
        settings: { player: { defaultSpeed: 1.25 } },
      })).status,
      200,
    );
    assert.equal(
      (await api(server.base, 'PUT', `/api/subtitles/${SUB_KEY}`, {
        name: 'a.srt',
        text: '字幕',
        clientUpdatedAt: 100,
      })).status,
      200,
    );
    assert.equal((await api(server.base, 'PUT', '/api/privacy', { cleanMode: true })).status, 200);
  } finally {
    stop(server);
  }
  await new Promise((resolve) => setTimeout(resolve, 300));

  server = await launch(dataDir);
  try {
    assert.equal((await api(server.base, 'GET', '/api/privacy')).data.cleanMode, true);
    const denied = await api(server.base, 'PUT', '/api/items', {
      items: [{ ...item('2', 'https://a.example/2'), title: '重启后覆盖' }],
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.data.code, 'clean_mode');
    assert.equal((await api(server.base, 'GET', '/api/items')).data.items.length, 0);

    assert.equal((await api(server.base, 'PUT', '/api/privacy', { cleanMode: false })).status, 200);
    const items = await api(server.base, 'GET', '/api/items');
    assert.equal(items.data.items.length, 1);
    assert.equal(items.data.items[0].title, '重启保留');
    assert.equal((await api(server.base, 'GET', `/api/profiles/${DEVICE_A}`)).data.settings.player.defaultSpeed, 1.25);
    assert.equal((await api(server.base, 'GET', `/api/subtitles/${SUB_KEY}`)).data.name, 'a.srt');
  } finally {
    stop(server);
  }
});

test('规则备份：解析规则与范围规则随快照存储，旧客户端不覆盖，干净模式隐藏', async () => {
  const dataDir = tempDir();
  const server = await launch(dataDir);
  try {
    const parserRules = [
      { id: 'site-a', name: '站点 A', matches: ['https://a.example/*'], fields: [{ key: 'title', selector: 'h1' }] },
      { id: 'site-b', name: '站点 B', matches: ['https://b.example/*'], fields: [] },
    ];
    const saved = await api(server.base, 'PUT', '/api/items', {
      items: [item('1', 'https://a.example/1')],
      parserRules,
      settings: { whitelist: ['a.example', ' b.example ', 'a.example', 123] },
    });
    assert.equal(saved.status, 200);
    const fetched = await api(server.base, 'GET', '/api/items');
    assert.equal(fetched.data.parserRules.length, 2);
    assert.equal(fetched.data.parserRules[0].id, 'site-a');
    assert.deepEqual(fetched.data.settings.whitelist, ['a.example', 'b.example']);

    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'items.json'), 'utf8'));
    assert.equal(onDisk.parserRules.length, 2, '规则应写进 items.json，随统一备份一起备份');
    assert.deepEqual(onDisk.settings.whitelist, ['a.example', 'b.example']);

    // 旧客户端不带规则字段：保留服务端已有规则
    const oldClient = await api(server.base, 'PUT', '/api/items', {
      items: [item('1', 'https://a.example/1'), item('2', 'https://a.example/2')],
    });
    assert.equal(oldClient.status, 200);
    const afterOld = await api(server.base, 'GET', '/api/items');
    assert.equal(afterOld.data.parserRules.length, 2);
    assert.deepEqual(afterOld.data.settings.whitelist, ['a.example', 'b.example']);

    // 显式传空数组才清空
    const cleared = await api(server.base, 'PUT', '/api/items', {
      items: [item('1', 'https://a.example/1'), item('2', 'https://a.example/2')],
      parserRules: [],
      settings: { whitelist: [] },
    });
    assert.equal(cleared.status, 200);
    const afterClear = await api(server.base, 'GET', '/api/items');
    assert.equal(afterClear.data.parserRules.length, 0);
    assert.deepEqual(afterClear.data.settings.whitelist, []);

    // 干净模式：读取不返回规则，写入被拒
    await api(server.base, 'PUT', '/api/items', {
      items: [item('1', 'https://a.example/1')],
      parserRules,
      settings: { whitelist: ['a.example'] },
    });
    assert.equal((await api(server.base, 'PUT', '/api/privacy', { cleanMode: true })).status, 200);
    const hidden = await api(server.base, 'GET', '/api/items');
    assert.equal(hidden.data.cleanMode, true);
    assert.equal(hidden.data.parserRules.length, 0);
    assert.deepEqual(hidden.data.settings.whitelist, []);
    const denied = await api(server.base, 'PUT', '/api/items', {
      items: [item('1', 'https://a.example/1')],
      parserRules: [],
      settings: { whitelist: [] },
    });
    assert.equal(denied.status, 403);
    assert.equal((await api(server.base, 'PUT', '/api/privacy', { cleanMode: false })).status, 200);
    const restored = await api(server.base, 'GET', '/api/items');
    assert.equal(restored.data.parserRules.length, 2);
    assert.deepEqual(restored.data.settings.whitelist, ['a.example']);
  } finally {
    stop(server);
  }
});

test('旧数据迁移：无修订号的旧数据与旧客户端可以平滑升级', async () => {
  const dataDir = tempDir();
  const PG_KEY = '1'.repeat(24);
  const legacyItem = {
    id: 'legacy-1',
    url: 'https://legacy.example/1',
    title: '旧收藏',
    tags: ['旧'],
    favorite: true,
    favoriteUpdatedAt: 1700000000100,
    watched: true,
    lastOpenedAt: 1700000000000,
    openCount: 7,
    extras: [],
    cover: '',
    source: { id: 'legacy', name: '旧站' },
    createdAt: 1600000000000,
    updatedAt: 1700000000100,
  };
  // 模拟迁移过来的旧数据目录：items.json 无 revision，记录无 favoriteRevision/openCountRevision，
  // 进度文件无 revision，且没有 revision.json。
  fs.writeFileSync(
    path.join(dataDir, 'items.json'),
    JSON.stringify({ schemaVersion: 1, updatedAt: 1700000000000, items: [legacyItem] }),
  );
  fs.mkdirSync(path.join(dataDir, 'progress'), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'progress', `${PG_KEY}.json`),
    JSON.stringify({
      key: PG_KEY,
      position: 12.5,
      duration: 100,
      clientUpdatedAt: 1700000000200,
      updatedAt: 1700000000201,
    }),
  );

  let server = await launch(dataDir);
  try {
    const items = await api(server.base, 'GET', '/api/items');
    assert.equal(items.status, 200);
    assert.equal(items.data.revision, 0, '旧快照没有修订号时按 0 读取');
    assert.equal(items.data.items.length, 1);
    assert.equal(items.data.items[0].title, '旧收藏');
    assert.equal(items.data.items[0].favorite, true);
    assert.equal(items.data.items[0].openCount, 7);
    const progress = await api(server.base, 'GET', `/api/progress/${PG_KEY}`);
    assert.equal(progress.status, 200);
    assert.equal(progress.data.revision, 0, '旧记录没有修订号时按 0 返回');
    assert.equal(progress.data.position, 12.5);

    // 旧客户端（不带 baseRevision）照常同步，且快照首次写入后分配新修订号；
    // 已存在条目的服务端最爱/播放次数不会被旧快照覆盖。
    const oldPut = await api(server.base, 'PUT', '/api/items', {
      items: [{ ...legacyItem, title: '旧客户端更新', favorite: false, openCount: 0 }],
    });
    assert.equal(oldPut.status, 200);
    assert.equal(oldPut.data.revision, 1);
    const afterOld = await api(server.base, 'GET', '/api/items');
    assert.equal(afterOld.data.items[0].title, '旧客户端更新');
    assert.equal(afterOld.data.items[0].favorite, true);
    assert.equal(afterOld.data.items[0].openCount, 7);
    const snapshotRevision = afterOld.data.revision;

    // 新客户端拿过期修订号提交快照被明确 409 拦截，不覆盖新数据
    const stalePut = await api(server.base, 'PUT', '/api/items', {
      baseRevision: 0,
      items: [{ ...legacyItem, title: '旧设备覆盖' }],
    });
    assert.equal(stalePut.status, 409);
    assert.equal(stalePut.data.code, 'revision_conflict');
    assert.equal(stalePut.data.datatype, 'snapshot');
    assert.equal(stalePut.data.revision, snapshotRevision);
    assert.equal((await api(server.base, 'GET', '/api/items')).data.items[0].title, '旧客户端更新');

    // 旧数据的条目 favoriteRevision=0：新客户端首次带 baseRevision=0 修改成功并获得权威修订号
    const fav = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: 'legacy-1',
      favorite: false,
      baseRevision: 0,
      clientUpdatedAt: 100,
    });
    assert.equal(fav.status, 200);
    assert.equal(fav.data.favorite, false);
    assert.ok(fav.data.favoriteRevision > 0);
    const favStale = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: 'legacy-1',
      favorite: true,
      baseRevision: 0,
      clientUpdatedAt: 9999999999999,
    });
    assert.equal(favStale.status, 409);
    assert.equal(favStale.data.code, 'revision_conflict');
    assert.equal(favStale.data.favorite, false);
    assert.equal(favStale.data.favoriteRevision, fav.data.favoriteRevision);

    // 旧进度记录 revision=0：新客户端首次带 baseRevision=0 写入成功并分配修订号
    const pg = await api(server.base, 'PUT', `/api/progress/${PG_KEY}`, {
      position: 30,
      duration: 100,
      clientUpdatedAt: 1,
      baseRevision: 0,
    });
    assert.equal(pg.status, 200);
    assert.ok(pg.data.revision > 0);
    const pgStale = await api(server.base, 'PUT', `/api/progress/${PG_KEY}`, {
      position: 60,
      duration: 100,
      clientUpdatedAt: 2,
      baseRevision: 0,
    });
    assert.equal(pgStale.status, 409);
    assert.equal(pgStale.data.code, 'revision_conflict');
    assert.equal(pgStale.data.datatype, 'progress');
    assert.equal(pgStale.data.record.position, 30);

    // 旧客户端不带 baseRevision 继续按时间戳兼容：更新的时间戳能写，更旧的时间戳被跳过
    const legacyNewer = await api(server.base, 'PUT', `/api/progress/${PG_KEY}`, {
      position: 70,
      duration: 100,
      clientUpdatedAt: 9999999999999,
    });
    assert.equal(legacyNewer.status, 200);
    assert.equal(legacyNewer.data.position, 70);
    const legacyOlder = await api(server.base, 'PUT', `/api/progress/${PG_KEY}`, {
      position: 80,
      duration: 100,
      clientUpdatedAt: 1,
    });
    assert.equal(legacyOlder.status, 200);
    assert.equal(legacyOlder.data.skipped, true);
    assert.equal(legacyOlder.data.position, 70);

    const revisionFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'revision.json'), 'utf8'));
    assert.ok(revisionFile.revision > 0, '首次新写入后应落盘 revision.json');
  } finally {
    stop(server);
  }

  await new Promise((resolve) => setTimeout(resolve, 300));
  server = await launch(dataDir);
  try {
    // 重启后快照修订号与服务端修订号计数都不回退
    const restarted = await api(server.base, 'GET', '/api/items');
    assert.equal(restarted.data.revision, 1);
    const staleAfterRestart = await api(server.base, 'PUT', '/api/items', {
      baseRevision: 0,
      items: [{ ...legacyItem, title: '重启后旧设备覆盖' }],
    });
    assert.equal(staleAfterRestart.status, 409);
    const newPut = await api(server.base, 'PUT', '/api/items', {
      baseRevision: 1,
      items: [{ ...legacyItem, title: '新客户端更新' }],
    });
    assert.equal(newPut.status, 200);
    assert.ok(newPut.data.revision > 1);
  } finally {
    stop(server);
  }
});

test('播放次数幂等：同一 requestId 重试不重复累加，快照与重启后仍可重放', async () => {
  const dataDir = tempDir();
  let server = await launch(dataDir);
  try {
    assert.equal(
      (await api(server.base, 'PUT', '/api/items', {
        baseRevision: 0,
        items: [
          item('1', 'https://a.example/1'),
          item('2', 'https://a.example/2'),
        ],
      })).status,
      200,
    );

    const first = await api(server.base, 'PATCH', '/api/items/open-count', {
      id: '1',
      delta: 1,
      requestId: 'req-1',
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.openCount, 1);
    assert.equal(first.data.replayed, false);
    assert.ok(first.data.openCountRevision > 0);

    const replay = await api(server.base, 'PATCH', '/api/items/open-count', {
      id: '1',
      delta: 1,
      requestId: 'req-1',
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.replayed, true);
    assert.equal(replay.data.openCount, 1);
    assert.equal(replay.data.openCountRevision, first.data.openCountRevision);

    const reused = await api(server.base, 'PATCH', '/api/items/open-count', {
      id: '1',
      delta: 2,
      requestId: 'req-1',
    });
    assert.equal(reused.status, 409);
    assert.equal(reused.data.code, 'request_id_reused');
    const reusedOtherId = await api(server.base, 'PATCH', '/api/items/open-count', {
      id: '2',
      delta: 1,
      requestId: 'req-1',
    });
    assert.equal(reusedOtherId.status, 409);
    assert.equal(reusedOtherId.data.code, 'request_id_reused');
    const badRequestId = await api(server.base, 'PATCH', '/api/items/open-count', {
      id: '1',
      delta: 1,
      requestId: 123,
    });
    assert.equal(badRequestId.status, 400);

    // 旧客户端不带 requestId 仍按增量累加，保持兼容
    const legacy = await api(server.base, 'PATCH', '/api/items/open-count', {
      id: '1',
      delta: 2,
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.data.openCount, 3);

    const fetched = await api(server.base, 'GET', '/api/items');
    assert.equal(fetched.data.items.find((row) => row.id === '1').openCount, 3);
    assert.equal('openCountRequests' in fetched.data, false, '内部幂等记录不通过 GET 暴露');

    // 完整快照 PUT 也必须保留幂等记录，否则完整同步后的重试会重复累加
    const putAgain = await api(server.base, 'PUT', '/api/items', {
      baseRevision: fetched.data.revision,
      items: [
        { ...item('1', 'https://a.example/1'), openCount: 0 },
        { ...item('2', 'https://a.example/2'), openCount: 0 },
      ],
    });
    assert.equal(putAgain.status, 200);
    const replayAfterPut = await api(server.base, 'PATCH', '/api/items/open-count', {
      id: '1',
      delta: 1,
      requestId: 'req-1',
    });
    assert.equal(replayAfterPut.status, 200);
    assert.equal(replayAfterPut.data.replayed, true);
    assert.equal(replayAfterPut.data.openCount, 1);
    assert.equal(
      (await api(server.base, 'GET', '/api/items')).data.items.find((row) => row.id === '1').openCount,
      3,
    );
  } finally {
    stop(server);
  }

  await new Promise((resolve) => setTimeout(resolve, 300));
  server = await launch(dataDir);
  try {
    // 重启后幂等记录仍在：重试返回原结果；新请求正常累加
    const replay = await api(server.base, 'PATCH', '/api/items/open-count', {
      id: '1',
      delta: 1,
      requestId: 'req-1',
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.replayed, true);
    assert.equal(replay.data.openCount, 1);
    const next = await api(server.base, 'PATCH', '/api/items/open-count', {
      id: '1',
      delta: 2,
      requestId: 'req-2',
    });
    assert.equal(next.status, 200);
    assert.equal(next.data.openCount, 5);
    assert.equal(next.data.replayed, false);
  } finally {
    stop(server);
  }
});

test('修订号可靠性：revision.json 损坏或写盘失败明确报错且不落数据', async () => {
  // 启动时 revision.json 已损坏：明确拒绝写入，不能从更小的修订号重新开始
  const brokenDir = tempDir();
  fs.writeFileSync(path.join(brokenDir, 'revision.json'), '{broken', 'utf8');
  let server = await launch(brokenDir);
  try {
    const health = await api(server.base, 'GET', '/api/health');
    assert.equal(health.data.revisionBroken, true);
    assert.equal(health.data.ok, false);
    const denied = await api(server.base, 'PUT', '/api/items', {
      baseRevision: 0,
      items: [item('1', 'https://a.example/1')],
    });
    assert.equal(denied.status, 500);
    assert.equal(denied.data.code, 'revision_persist_failed');
    assert.equal(fs.existsSync(path.join(brokenDir, 'items.json')), false, '修订号失败时不得写入快照');
  } finally {
    stop(server);
  }

  const dataDir = tempDir();
  server = await launch(dataDir);
  try {
    assert.equal(
      (await api(server.base, 'PUT', '/api/items', {
        baseRevision: 0,
        items: [item('1', 'https://a.example/1')],
      })).status,
      200,
    );
    const HL_KEY = 'a'.repeat(24);
    const PG_KEY = 'b'.repeat(24);
    const SUB_KEY = 'c'.repeat(24);
    const hl = await api(server.base, 'PUT', `/api/highlights/${HL_KEY}`, {
      at: 5,
      clientUpdatedAt: 100,
      baseRevision: 0,
    });
    assert.equal(hl.status, 200);
    const pg = await api(server.base, 'PUT', `/api/progress/${PG_KEY}`, {
      position: 5,
      duration: 100,
      clientUpdatedAt: 100,
      baseRevision: 0,
    });
    assert.equal(pg.status, 200);
    const sub = await api(server.base, 'PUT', `/api/subtitles/${SUB_KEY}`, {
      name: 'a.srt',
      text: '原文',
      clientUpdatedAt: 100,
      baseRevision: 0,
    });
    assert.equal(sub.status, 200);

    // 模拟修订号写盘失败：把 revision.json 换成目录，rename 必然失败
    const revisionPath = path.join(dataDir, 'revision.json');
    fs.unlinkSync(revisionPath);
    fs.mkdirSync(revisionPath);
    const snapshotBefore = await api(server.base, 'GET', '/api/items');
    const failedCalls = [
      api(server.base, 'PUT', '/api/items', {
        baseRevision: snapshotBefore.data.revision,
        items: [item('1', 'https://a.example/1')],
      }),
      api(server.base, 'PATCH', '/api/items/favorite', {
        id: '1',
        favorite: true,
        baseRevision: 0,
        clientUpdatedAt: 1,
      }),
      api(server.base, 'PATCH', '/api/items/open-count', {
        id: '1',
        delta: 1,
        requestId: 'req-fail',
      }),
      api(server.base, 'PUT', `/api/highlights/${HL_KEY}`, {
        at: 9,
        clientUpdatedAt: 200,
        baseRevision: hl.data.revision,
      }),
      api(server.base, 'PUT', `/api/progress/${PG_KEY}`, {
        position: 9,
        duration: 100,
        clientUpdatedAt: 200,
        baseRevision: pg.data.revision,
      }),
      api(server.base, 'PUT', `/api/subtitles/${SUB_KEY}`, {
        name: 'a.srt',
        text: '覆盖',
        clientUpdatedAt: 200,
        baseRevision: sub.data.revision,
      }),
      api(server.base, 'DELETE', `/api/subtitles/${SUB_KEY}?baseRevision=${sub.data.revision}`),
    ];
    for (const result of await Promise.all(failedCalls)) {
      assert.equal(result.status, 500);
      assert.equal(result.data.code, 'revision_persist_failed');
    }
    // 所有写入都不生效：收藏、最爱、计数、高光、进度、字幕保持原样
    const afterFail = await api(server.base, 'GET', '/api/items');
    const itemAfter = afterFail.data.items.find((row) => row.id === '1');
    assert.equal(itemAfter.favorite, false);
    assert.equal(itemAfter.openCount, 0);
    assert.equal((await api(server.base, 'GET', `/api/highlights/${HL_KEY}`)).data.at, 5);
    assert.equal((await api(server.base, 'GET', `/api/progress/${PG_KEY}`)).data.position, 5);
    assert.equal((await api(server.base, 'GET', `/api/subtitles/${SUB_KEY}`)).data.text, '原文');

    // 修复磁盘后，同一请求正常写入；失败期间没有登记幂等记录，重试会真正累加
    fs.rmdirSync(revisionPath);
    const favRetry = await api(server.base, 'PATCH', '/api/items/favorite', {
      id: '1',
      favorite: true,
      baseRevision: 0,
      clientUpdatedAt: 1,
    });
    assert.equal(favRetry.status, 200);
    assert.ok(favRetry.data.favoriteRevision > hl.data.revision);
    const playRetry = await api(server.base, 'PATCH', '/api/items/open-count', {
      id: '1',
      delta: 1,
      requestId: 'req-fail',
    });
    assert.equal(playRetry.status, 200);
    assert.equal(playRetry.data.replayed, false);
    assert.equal(playRetry.data.openCount, 1);
    const revisionFile = JSON.parse(fs.readFileSync(revisionPath, 'utf8'));
    assert.ok(revisionFile.revision >= favRetry.data.favoriteRevision);
  } finally {
    stop(server);
  }
});

test('删除墓碑生命周期：保留期内保留，过期进账本并拦截旧设备复活', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const old = now - 120 * DAY;
  const dataDir = tempDir();
  const subOld = 'a'.repeat(24);
  const subRecent = 'b'.repeat(24);
  const subNormal = 'c'.repeat(24);
  const hlOld = 'd'.repeat(24);
  const hlRecent = 'e'.repeat(24);
  const pgOld = 'f'.repeat(24);
  const pgRecent = '1'.repeat(24);
  const ledgerKeep = '2'.repeat(24);
  const ledgerExpired = '3'.repeat(24);
  const profileOld = 'aabbccdd11223344';
  const profileRecent = 'aabbccdd55667788';
  fs.mkdirSync(path.join(dataDir, 'subtitles'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'highlights'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'progress'), { recursive: true });
  const writeRecord = (sub, key, data) =>
    fs.writeFileSync(path.join(dataDir, sub, `${key}.json`), JSON.stringify(data), 'utf8');
  writeRecord('subtitles', subOld, {
    key: subOld, deleted: true, deletedAt: old, clientUpdatedAt: old, updatedAt: old, revision: 10,
  });
  writeRecord('subtitles', subRecent, {
    key: subRecent, deleted: true, deletedAt: now, clientUpdatedAt: now, updatedAt: now, revision: 11,
  });
  writeRecord('subtitles', subNormal, {
    key: subNormal, name: 'n.srt', text: '正常字幕', style: {}, clientUpdatedAt: old, updatedAt: old, revision: 12,
  });
  writeRecord('highlights', hlOld, {
    key: hlOld, at: 0, clientUpdatedAt: old, updatedAt: old, revision: 13,
  });
  writeRecord('highlights', hlRecent, {
    key: hlRecent, at: 0, clientUpdatedAt: now, updatedAt: now, revision: 14,
  });
  writeRecord('progress', pgOld, {
    key: pgOld, position: 0, duration: 100, clientUpdatedAt: old, updatedAt: old, revision: 15,
  });
  writeRecord('progress', pgRecent, {
    key: pgRecent, position: 0, duration: 100, clientUpdatedAt: now, updatedAt: now, revision: 16,
  });
  fs.writeFileSync(
    path.join(dataDir, 'deleted-profiles.json'),
    JSON.stringify({ [profileOld]: old, [profileRecent]: now }),
  );
  fs.writeFileSync(path.join(dataDir, 'revision.json'), JSON.stringify({ revision: 50 }));
  fs.writeFileSync(
    path.join(dataDir, 'tombstone-ledger.json'),
    JSON.stringify({
      subtitles: {
        [ledgerKeep]: {
          key: ledgerKeep, deleted: true, deletedAt: old - DAY, clientUpdatedAt: old - DAY,
          revision: 20, updatedAt: old - DAY, purgedAt: now - 10 * DAY,
        },
        [ledgerExpired]: {
          key: ledgerExpired, deleted: true, deletedAt: old, clientUpdatedAt: old,
          revision: 21, updatedAt: old, purgedAt: now - 200 * DAY,
        },
      },
      highlights: {
        [ledgerKeep]: {
          key: ledgerKeep, deleted: true, deletedAt: old - DAY, clientUpdatedAt: old - DAY,
          revision: 20, updatedAt: old - DAY, purgedAt: now - 10 * DAY,
        },
      },
      progress: {},
    }),
  );

  const server = await launch(dataDir);
  try {
    // 启动清理：过期墓碑文件移除并进入账本；保留期内墓碑与正常记录不动；过期账本条目被遗忘
    assert.equal(fs.existsSync(path.join(dataDir, 'subtitles', `${subOld}.json`)), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'subtitles', `${subRecent}.json`)), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'subtitles', `${subNormal}.json`)), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'highlights', `${hlOld}.json`)), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'highlights', `${hlRecent}.json`)), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'progress', `${pgOld}.json`)), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'progress', `${pgRecent}.json`)), true);
    const deletedProfiles = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'deleted-profiles.json'), 'utf8'),
    );
    assert.equal(deletedProfiles[profileOld], undefined);
    assert.equal(deletedProfiles[profileRecent], now);
    const ledger = JSON.parse(fs.readFileSync(path.join(dataDir, 'tombstone-ledger.json'), 'utf8'));
    assert.ok(ledger.subtitles[subOld], '过期字幕墓碑应进入账本');
    assert.ok(ledger.subtitles[ledgerKeep], '未过期账本条目应保留');
    assert.equal(ledger.subtitles[ledgerExpired], undefined, '过期账本条目应被清理');
    assert.ok(ledger.highlights[hlOld]);
    assert.ok(ledger.progress[pgOld]);

    const list = await api(server.base, 'GET', '/api/subtitles');
    const keys = list.data.subtitles.map((row) => row.key);
    assert.ok(keys.includes(subRecent));
    assert.ok(keys.includes(subNormal));
    assert.equal(keys.includes(subOld), false, '过期墓碑不再出现在列表');
    assert.equal((await api(server.base, 'GET', `/api/subtitles/${subOld}`)).status, 404);

    // 手动清理接口可再次执行且幂等；新写入的过期墓碑能被它当场清理
    const manual = await api(server.base, 'POST', '/api/tombstones/cleanup', {});
    assert.equal(manual.status, 200);
    assert.equal(manual.data.removed.subtitles, 0);
    const manualKey = '4'.repeat(24);
    writeRecord('subtitles', manualKey, {
      key: manualKey, deleted: true, deletedAt: old, clientUpdatedAt: old, updatedAt: old, revision: 30,
    });
    const manual2 = await api(server.base, 'POST', '/api/tombstones/cleanup', {});
    assert.equal(manual2.status, 200);
    assert.equal(manual2.data.removed.subtitles, 1);
    assert.equal(fs.existsSync(path.join(dataDir, 'subtitles', `${manualKey}.json`)), false);

    // 旧设备重新上线：
    // 1) 旧协议字幕上传（无 baseRevision、旧时间戳）被跳过，不复活
    const oldSubUpload = await api(server.base, 'PUT', `/api/subtitles/${subOld}`, {
      name: 'old.srt',
      text: '旧设备字幕',
      clientUpdatedAt: old,
    });
    assert.equal(oldSubUpload.status, 200);
    assert.equal(oldSubUpload.data.skipped, true);
    assert.equal(oldSubUpload.data.deleted, true);
    assert.equal(oldSubUpload.data.revision, 10);
    assert.equal((await api(server.base, 'GET', `/api/subtitles/${subOld}`)).status, 404);
    // 2) 新协议旧修订号上传返回 409 + 墓碑账本记录，客户端可据此清理本地
    const staleSubUpload = await api(server.base, 'PUT', `/api/subtitles/${subOld}`, {
      name: 'stale.srt',
      text: '旧修订号字幕',
      clientUpdatedAt: now,
      baseRevision: 0,
    });
    assert.equal(staleSubUpload.status, 409);
    assert.equal(staleSubUpload.data.code, 'revision_conflict');
    assert.equal(staleSubUpload.data.record.deleted, true);
    assert.equal(staleSubUpload.data.revision, 10);
    // 3) 明确携带匹配账本修订号的新版本上传可恢复，并移除账本拦截
    const restoreSub = await api(server.base, 'PUT', `/api/subtitles/${subOld}`, {
      name: 'new.srt',
      text: '重新上传恢复',
      clientUpdatedAt: now + 1000,
      baseRevision: 10,
    });
    assert.equal(restoreSub.status, 200);
    assert.equal(restoreSub.data.deleted, false);
    const ledgerAfterRestore = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'tombstone-ledger.json'), 'utf8'),
    );
    assert.equal(ledgerAfterRestore.subtitles[subOld], undefined);
    assert.equal((await api(server.base, 'GET', `/api/subtitles/${subOld}`)).data.text, '重新上传恢复');

    // 高光旧设备：旧时间戳被跳过；旧修订号 409；匹配账本修订号可恢复
    const oldHl = await api(server.base, 'PUT', `/api/highlights/${ledgerKeep}`, {
      at: 12,
      clientUpdatedAt: old - 2 * DAY,
    });
    assert.equal(oldHl.status, 200);
    assert.equal(oldHl.data.skipped, true);
    assert.equal(oldHl.data.at, 0);
    assert.equal(oldHl.data.revision, 20);
    const staleHl = await api(server.base, 'PUT', `/api/highlights/${hlOld}`, {
      at: 12,
      clientUpdatedAt: now,
      baseRevision: 0,
    });
    assert.equal(staleHl.status, 409);
    assert.equal(staleHl.data.record.at, 0);
    assert.equal(staleHl.data.revision, 13);
    const restoreHl = await api(server.base, 'PUT', `/api/highlights/${hlOld}`, {
      at: 7,
      clientUpdatedAt: now + 1000,
      baseRevision: 13,
    });
    assert.equal(restoreHl.status, 200);
    assert.equal(restoreHl.data.at, 7);

    // 进度旧设备：旧修订号 409 返回 position=0 墓碑；匹配账本修订号可恢复
    const stalePg = await api(server.base, 'PUT', `/api/progress/${pgOld}`, {
      position: 50,
      duration: 100,
      clientUpdatedAt: now,
      baseRevision: 0,
    });
    assert.equal(stalePg.status, 409);
    assert.equal(stalePg.data.record.position, 0);
    assert.equal(stalePg.data.revision, 15);
    const restorePg = await api(server.base, 'PUT', `/api/progress/${pgOld}`, {
      position: 8,
      duration: 100,
      clientUpdatedAt: now + 1000,
      baseRevision: 15,
    });
    assert.equal(restorePg.status, 200);
    assert.equal(restorePg.data.position, 8);

    // 账本过期被遗忘后的 key：旧设备上传按全新内容接受
    const forgottenUpload = await api(server.base, 'PUT', `/api/subtitles/${ledgerExpired}`, {
      name: 'forgotten.srt',
      text: '很久以前删除的 key',
      clientUpdatedAt: old,
      baseRevision: 0,
    });
    assert.equal(forgottenUpload.status, 200);
    assert.equal(forgottenUpload.data.deleted, false);
  } finally {
    stop(server);
  }
});