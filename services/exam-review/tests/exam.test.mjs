import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import '../js/merge.js';

const M = globalThis.ExamMerge;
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

async function postProgress(base, payload) {
  const res = await fetch(base + '/api/progress', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

async function getProgress(base) {
  return (await fetch(base + '/api/progress')).json();
}

test('exam-review：merge 模块满足交换律、幂等与删除墓碑', () => {
  const a = {
    state: { pointState: { x: 'ok' }, newsRead: { n1: true }, stars: {}, dailyDone: { '2026-12-25': { t1: true } } },
    versions: { pointState: { x: 100 }, newsRead: { n1: 100 }, dailyDone: { '2026-12-25': { t1: 100 } } },
    updatedAt: 100,
  };
  const b = {
    state: { pointState: { y: 'review' }, newsRead: {}, stars: { s1: true }, dailyDone: { '2026-12-25': { t2: true } } },
    versions: { pointState: { y: 200 }, stars: { s1: 200 }, dailyDone: { '2026-12-25': { t2: 200 } } },
    updatedAt: 200,
  };
  const ab = M.mergeDocs(a, b);
  const ba = M.mergeDocs(b, a);
  assert.ok(M.docsEqual(ab, ba), '合并应满足交换律');
  assert.ok(M.docsEqual(ab, M.mergeDocs(ab, a)), '重复合并应幂等');
  assert.deepEqual(ab.state.pointState, { x: 'ok', y: 'review' });
  assert.deepEqual(ab.state.newsRead, { n1: true });
  assert.deepEqual(ab.state.stars, { s1: true });
  assert.deepEqual(Object.keys(ab.state.dailyDone['2026-12-25']).sort(), ['t1', 't2']);

  const v1 = M.sanitizeVersions({}, { pointState: { x: 'ok' } }, 100);
  const v2 = M.applyDiff({ pointState: { x: 'ok' } }, {}, v1, 200);
  assert.equal(v2.pointState.x, 200, '删除条目应写入墓碑版本');

  const afterDelete = M.mergeDocs(
    { state: {}, versions: v2, updatedAt: 200 },
    { state: { pointState: { x: 'ok' } }, versions: { pointState: { x: 150 } }, updatedAt: 150 },
  );
  assert.equal(afterDelete.state.pointState.x, undefined, '旧版本不能复活已删除条目');
});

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

    const empty = await getProgress(base);
    assert.deepEqual(empty.state, { pointState: {}, newsRead: {}, stars: {}, dailyDone: {} });
    assert.equal(empty.updatedAt, 0);

    const savedAt = 1700000000000;
    const save = await postProgress(base, {
      state: { done: ['gj-1'], current: 'gj-3' },
      updatedAt: savedAt,
    });
    assert.equal(save.status, 200);
    assert.equal(save.data.ok, true);
    assert.ok(save.data.updatedAt > 0);

    const invalid = await postProgress(base, { state: null });
    assert.equal(invalid.status, 400);

    const daily = await (await fetch(base + '/api/daily')).json();
    assert.ok(daily.date);
    assert.ok(Array.isArray(daily.sections));
    assert.ok(fs.existsSync(path.join(dataDir, 'daily.json')));

    const indexHtml = await (await fetch(base + '/exam/')).text();
    assert.ok(indexHtml.includes('js/merge.js'));
    assert.ok(indexHtml.includes('js/app.js'));
    const mergeJs = await fetch(base + '/js/merge.js');
    assert.equal(mergeJs.status, 200);
    assert.ok((await mergeJs.text()).includes('ExamMerge'));

    // 旧格式 payload（没有 versions）仍兼容，但只合并有值条目
    const legacy = await postProgress(base, {
      state: { pointState: { p1: 'ok' }, newsRead: { n1: true }, stars: {}, dailyDone: { '2026-12-25': { t1: true } } },
      updatedAt: 1000,
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.data.changed, true);
    assert.equal(legacy.data.state.pointState.p1, 'ok');
    assert.equal(legacy.data.versions.pointState.p1, 1000);

    // 设备 B 只推自己改的条目：不能覆盖设备 A 的 p1 / t1
    const deviceB = await postProgress(base, {
      state: { pointState: { p2: 'review' }, dailyDone: { '2026-12-25': { t2: true } } },
      versions: { pointState: { p2: 2000 }, dailyDone: { '2026-12-25': { t2: 2000 } } },
      updatedAt: 2000,
    });
    assert.equal(deviceB.status, 200);
    assert.deepEqual(deviceB.data.state.pointState, { p1: 'ok', p2: 'review' });
    assert.deepEqual(Object.keys(deviceB.data.state.dailyDone['2026-12-25']).sort(), ['t1', 't2']);

    // 修改同一条目：版本更新的赢，其它条目不受影响
    const override = await postProgress(base, {
      state: { pointState: { p1: 'review' } },
      versions: { pointState: { p1: 3000 } },
      updatedAt: 3000,
    });
    assert.equal(override.data.state.pointState.p1, 'review');
    assert.equal(override.data.state.pointState.p2, 'review');

    // 旧版本写入被忽略
    const stale = await postProgress(base, {
      state: { pointState: { p1: 'ok' } },
      versions: { pointState: { p1: 1500 } },
      updatedAt: 1500,
    });
    assert.equal(stale.data.state.pointState.p1, 'review');

    // 删除墓碑：p1 删除后，旧版本不能复活，新版本可以重新设置
    const deleted = await postProgress(base, {
      state: { pointState: { p2: 'review' } },
      versions: { pointState: { p1: 4000, p2: 2000 } },
      updatedAt: 4000,
    });
    assert.equal(deleted.data.state.pointState.p1, undefined);
    assert.equal(deleted.data.versions.pointState.p1, 4000);
    assert.equal(deleted.data.state.pointState.p2, 'review');

    const resurrectOld = await postProgress(base, {
      state: { pointState: { p1: 'ok' } },
      versions: { pointState: { p1: 3500 } },
      updatedAt: 3500,
    });
    assert.equal(resurrectOld.data.state.pointState.p1, undefined);

    const resurrectNew = await postProgress(base, {
      state: { pointState: { p1: 'ok' } },
      versions: { pointState: { p1: 5000 } },
      updatedAt: 5000,
    });
    assert.equal(resurrectNew.data.state.pointState.p1, 'ok');

    // 旧格式只合并有值条目，不会删掉其它设备的条目
    const legacyMerge = await postProgress(base, {
      state: { pointState: { p2: 'ok' } },
      updatedAt: 6000,
    });
    assert.equal(legacyMerge.data.state.pointState.p1, 'ok');
    assert.equal(legacyMerge.data.state.pointState.p2, 'ok');

    // 打卡删除同样走墓碑
    const untick = await postProgress(base, {
      state: { dailyDone: { '2026-12-25': { t2: true } } },
      versions: { dailyDone: { '2026-12-25': { t1: 7000, t2: 2000 } } },
      updatedAt: 7000,
    });
    assert.equal(untick.data.state.dailyDone['2026-12-25'].t1, undefined);
    assert.equal(untick.data.state.dailyDone['2026-12-25'].t2, true);
    const tickOld = await postProgress(base, {
      state: { dailyDone: { '2026-12-25': { t1: true } } },
      versions: { dailyDone: { '2026-12-25': { t1: 2500 } } },
      updatedAt: 2500,
    });
    assert.equal(tickOld.data.state.dailyDone['2026-12-25'].t1, undefined);

    // 同版本冲突结果确定：取字符串序较大者，重复推送结果一致
    await postProgress(base, {
      state: { pointState: { tie: 'ok' } },
      versions: { pointState: { tie: 8000 } },
      updatedAt: 8000,
    });
    const tieA = await postProgress(base, {
      state: { pointState: { tie: 'review' } },
      versions: { pointState: { tie: 8000 } },
      updatedAt: 8000,
    });
    const tieB = await postProgress(base, {
      state: { pointState: { tie: 'ok' } },
      versions: { pointState: { tie: 8000 } },
      updatedAt: 8000,
    });
    assert.equal(tieA.data.state.pointState.tie, 'review');
    assert.equal(tieB.data.state.pointState.tie, 'review');

    // 打卡只保留最近 14 天（含旧日期时会被裁掉）
    const manyDays = {};
    const versions = {};
    for (let i = 1; i <= 15; i++) {
      const date = `2027-01-${String(i).padStart(2, '0')}`;
      manyDays[date] = { t: true };
      versions[date] = { t: 9000 + i };
    }
    const pruned = await postProgress(base, {
      state: { dailyDone: manyDays },
      versions: { dailyDone: versions },
      updatedAt: 9100,
    });
    const keptDates = Object.keys(pruned.data.state.dailyDone).sort();
    assert.equal(keptDates.length, 14);
    assert.equal(keptDates[0], '2027-01-02');
    assert.equal(keptDates[keptDates.length - 1], '2027-01-15');
    assert.equal(pruned.data.state.dailyDone['2026-12-25'], undefined);

    // 持久化到 progress.json，重启前读回一致
    const final = await getProgress(base);
    assert.equal(final.state.pointState.p1, 'ok');
    assert.equal(final.state.dailyDone['2027-01-15'].t, true);
    assert.ok(fs.existsSync(path.join(dataDir, 'progress.json')));

    const healthWithProgress = await (await fetch(base + '/api/health')).json();
    assert.equal(healthWithProgress.progressUpdatedAt, final.updatedAt);
    assert.ok(healthWithProgress.progressEntries > 0);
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
