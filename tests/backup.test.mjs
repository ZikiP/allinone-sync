import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../lib/config.mjs';
import {
  pruneCloudSnapshots,
  pruneLocalSnapshots,
  restoreBackup,
  verifyManifest,
} from '../lib/backup.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '..');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'allinone-backup-test-'));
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

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function runCli(script, args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => (output += chunk.toString('utf8')));
    child.on('close', (code) => resolve({ code, output }));
  });
}

async function buildFixture() {
  const root = tempDir();
  const favourDir = path.join(root, 'data', 'favour-sync');
  const zenoDir = path.join(root, 'data', 'zeno-sync');
  const examDir = path.join(root, 'data', 'exam-review');
  const relayDir = path.join(root, 'data', 'relay');
  fs.mkdirSync(path.join(relayDir, 'files'), { recursive: true });
  fs.mkdirSync(path.join(favourDir, 'profiles'), { recursive: true });
  fs.mkdirSync(path.join(favourDir, 'subtitles'), { recursive: true });
  fs.mkdirSync(path.join(favourDir, 'highlights'), { recursive: true });
  fs.mkdirSync(path.join(favourDir, 'progress'), { recursive: true });
  fs.mkdirSync(path.join(favourDir, 'backups'), { recursive: true });
  fs.mkdirSync(zenoDir, { recursive: true });
  fs.mkdirSync(examDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });

  writeJson(path.join(favourDir, 'items.json'), {
    schemaVersion: 1,
    items: [{ id: '1', title: '原始收藏' }],
    parserRules: [{ id: 'site-a', name: '站点 A', matches: ['https://a.example/*'] }],
    settings: { whitelist: ['a.example'] },
  });
  fs.writeFileSync(path.join(favourDir, 'token.txt'), 'favour-token', 'utf8');
  writeJson(path.join(favourDir, 'storage.json'), { profilesDir: path.join(favourDir, 'old-profiles') });
  writeJson(path.join(favourDir, 'profiles', 'p1.json'), { settings: { speed: 1.25 } });
  writeJson(path.join(favourDir, 'subtitles', 's1.json'), { name: 'a.srt' });
  writeJson(path.join(favourDir, 'highlights', 'h1.json'), { at: 10 });
  writeJson(path.join(favourDir, 'progress', 'pr1.json'), { position: 20 });
  writeJson(path.join(favourDir, 'privacy.json'), { cleanMode: false });
  writeJson(path.join(favourDir, 'revision.json'), { revision: 5 });
  writeJson(path.join(favourDir, 'backups', 'items-1.json'), { old: true });

  const dbPath = path.join(zenoDir, 'zeno.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)');
  db.prepare('INSERT INTO settings VALUES (?, ?)').run('theme', '"dark"');
  db.close();
  fs.writeFileSync(path.join(zenoDir, 'token.txt'), 'zeno-token', 'utf8');

  writeJson(path.join(examDir, 'progress.json'), {
    state: { pointState: { p1: 'ok' }, newsRead: {}, stars: {}, dailyDone: {} },
    versions: { pointState: { p1: 100 }, newsRead: {}, stars: {}, dailyDone: {} },
    updatedAt: 100,
  });
  writeJson(path.join(examDir, 'daily.json'), { date: '2026-12-26', sections: [] });
  writeJson(path.join(relayDir, 'store.json'), {
    version: 1,
    texts: [{ id: 't1', content: '-----BEGIN KEY-----', createdAt: 100, expiresAt: 9999999999999 }],
    files: [],
  });
  fs.writeFileSync(path.join(relayDir, 'files', 'secret-key'), 'private material', 'utf8');
  fs.writeFileSync(path.join(relayDir, 'token.txt'), 'relay-token', 'utf8');

  fs.writeFileSync(path.join(root, 'data', 'token.txt'), 'platform-token', 'utf8');
  writeJson(path.join(root, 'logs', 'allinone-sync.log'), { noop: true });

  const [platformPort, favourPort, zenoPort, examPort, relayPort] = await Promise.all([
    freePort(),
    freePort(),
    freePort(),
    freePort(),
    freePort(),
  ]);
  const config = {
    platform: {
      id: 'allinone-sync',
      name: 'Test Platform',
      port: platformPort,
      host: '127.0.0.1',
      basePath: '/sync',
      tokenFile: path.join(root, 'data', 'token.txt'),
      logFile: path.join(root, 'logs', 'allinone-sync.log'),
      autoStart: false,
      autoRestart: false,
    },
    backup: {
      dir: path.join(root, 'backups'),
      oneDriveDir: path.join(root, 'onedrive', 'allinone-sync'),
      keepLocal: 2,
      keepDaily: 14,
      keepWeekly: 8,
      keepMonthly: 6,
      includeTokens: false,
      includeLogs: false,
      stateFile: path.join(root, 'data', 'backup-state.json'),
      logFile: path.join(root, 'logs', 'backup.log'),
      scheduleTime: '03:30',
    },
    services: [
      {
        id: 'favour-sync',
        name: 'Favour Sync',
        kind: 'favour',
        dir: path.join(root, 'services', 'favour-sync'),
        port: favourPort,
        env: { FAVOUR_SYNC_DIR: favourDir },
      },
      {
        id: 'zeno-sync',
        name: 'Zeno Sync',
        kind: 'zeno',
        dir: path.join(root, 'services', 'zeno-sync'),
        port: zenoPort,
        env: { ZENO_SYNC_DIR: zenoDir, DB_PATH: dbPath },
      },
      {
        id: 'exam-review',
        name: 'Exam Review',
        kind: 'exam',
        dir: path.join(root, 'services', 'exam-review'),
        port: examPort,
        env: { EXAM_DATA_DIR: examDir },
      },
      {
        id: 'relay',
        name: 'Relay',
        kind: 'relay',
        dir: path.join(root, 'services', 'relay'),
        port: relayPort,
        env: { RELAY_DATA_DIR: relayDir },
      },
    ],
  };
  const configFile = path.join(root, 'services.json');
  const localFile = path.join(root, 'services.local.json');
  writeJson(configFile, config);
  writeJson(localFile, {});
  return { root, favourDir, zenoDir, examDir, relayDir, dbPath, config, configFile, localFile };
}

test('备份：CLI 生成快照、manifest 校验、OneDrive 复制与恢复往返', async () => {
  const fx = await buildFixture();
  try {
    const env = {
      ALLINONE_ROOT: fx.root,
      ALLINONE_CONFIG: fx.configFile,
      ALLINONE_LOCAL_CONFIG: fx.localFile,
    };
    const backupRun = await runCli(path.join(REPO_ROOT, 'scripts', 'backup.mjs'), [], env);
    assert.equal(backupRun.code, 0, backupRun.output);

    const state = JSON.parse(fs.readFileSync(path.join(fx.root, 'data', 'backup-state.json'), 'utf8'));
    assert.equal(state.ok, true);
    assert.ok(state.snapshot);
    assert.ok(fs.existsSync(state.snapshotDir));
    assert.ok(state.oneDriveSnapshot && fs.existsSync(state.oneDriveSnapshot));
    assert.ok(state.files > 0);
    assert.ok(state.bytes > 0);

    const verified = verifyManifest(state.oneDriveSnapshot);
    assert.equal(verified.ok, true, verified.errors.join('\n'));
    const paths = verified.manifest.files.map((f) => f.path);
    assert.ok(paths.includes('favour-sync/items.json'));
    assert.ok(paths.includes('favour-sync/profiles/p1.json'));
    assert.ok(paths.includes('zeno-sync/zeno.db'));
    assert.ok(paths.includes('exam-review/progress.json'));
    assert.ok(paths.includes('platform/services.json'));
    assert.ok(!paths.includes('favour-sync/token.txt'), '默认不备份 favour 令牌');
    assert.ok(!paths.some((p) => p.startsWith('favour-sync/backups/')), '不备份 favour 自身备份目录');
    assert.ok(!paths.includes('exam-review/daily.json'), '不备份派生缓存 daily.json');
    assert.ok(!paths.includes('platform/token.txt'), '默认不备份平台令牌');
    assert.ok(!paths.some((p) => p.startsWith('relay/')), '中转站临时数据（可能含密钥）不进入云备份');

    const snapDb = new DatabaseSync(path.join(state.snapshotDir, 'zeno-sync', 'zeno.db'), { readOnly: true });
    assert.equal(snapDb.prepare('SELECT value FROM settings WHERE key = ?').get('theme').value, '"dark"');
    snapDb.close();

    // 模拟活跃数据被改坏
    writeJson(path.join(fx.favourDir, 'items.json'), { schemaVersion: 1, items: [{ id: '2', title: '被改坏' }], parserRules: [], settings: { whitelist: [] } });
    writeJson(path.join(fx.favourDir, 'profiles', 'p1.json'), { settings: { speed: 9 } });
    writeJson(path.join(fx.favourDir, 'storage.json'), { profilesDir: 'bad-path' });
    fs.writeFileSync(path.join(fx.favourDir, 'token.txt'), 'new-favour-token', 'utf8');

    const liveDb = new DatabaseSync(fx.dbPath);
    liveDb.prepare('UPDATE settings SET value = ? WHERE key = ?').run('"light"', 'theme');
    liveDb.close();
    fs.writeFileSync(fx.dbPath + '-wal', 'stale-wal', 'utf8');
    fs.writeFileSync(fx.dbPath + '-shm', 'stale-shm', 'utf8');

    writeJson(path.join(fx.examDir, 'progress.json'), { state: { pointState: { p1: 'review' } }, versions: {}, updatedAt: 999 });
    writeJson(path.join(fx.examDir, 'daily.json'), { date: '2026-12-26', sections: [{ key: 'x' }] });

    const config = loadConfig({ configFile: fx.configFile, localFile: fx.localFile });
    const restored = await restoreBackup({
      snapshotDir: state.snapshotDir,
      config,
      force: true,
      log: () => {},
    });
    assert.equal(restored.ok, true);
    assert.ok(restored.preRestoreDir && fs.existsSync(restored.preRestoreDir));
    assert.deepEqual(restored.restored.sort(), ['exam-review', 'favour-sync', 'platform', 'zeno-sync']);

    const restoredFavour = JSON.parse(fs.readFileSync(path.join(fx.favourDir, 'items.json'), 'utf8'));
    assert.equal(restoredFavour.items[0].title, '原始收藏');
    assert.equal(restoredFavour.parserRules[0].id, 'site-a');
    assert.deepEqual(restoredFavour.settings.whitelist, ['a.example']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fx.favourDir, 'profiles', 'p1.json'), 'utf8')).settings.speed, 1.25);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(fx.favourDir, 'storage.json'), 'utf8')).profilesDir,
      path.join(fx.favourDir, 'profiles'),
    );
    assert.equal(fs.readFileSync(path.join(fx.favourDir, 'token.txt'), 'utf8'), 'new-favour-token', '未备份的令牌保持不变');

    const checkDb = new DatabaseSync(fx.dbPath, { readOnly: true });
    assert.equal(checkDb.prepare('SELECT value FROM settings WHERE key = ?').get('theme').value, '"dark"');
    checkDb.close();
    assert.equal(fs.existsSync(fx.dbPath + '-wal'), false, '恢复数据库时应清掉旧 WAL');
    assert.equal(fs.existsSync(fx.dbPath + '-shm'), false, '恢复数据库时应清掉旧 SHM');
    assert.equal(fs.readFileSync(path.join(fx.zenoDir, 'token.txt'), 'utf8'), 'zeno-token');

    assert.equal(
      JSON.parse(fs.readFileSync(path.join(fx.examDir, 'progress.json'), 'utf8')).state.pointState.p1,
      'ok',
    );
    assert.equal(fs.existsSync(path.join(fx.examDir, 'daily.json')), false, '恢复后清理派生 daily.json');

    // 篡改检测
    fs.appendFileSync(path.join(state.snapshotDir, 'exam-review', 'progress.json'), ' ', 'utf8');
    const tampered = verifyManifest(state.snapshotDir);
    assert.equal(tampered.ok, false);
    assert.ok(tampered.errors.some((e) => e.includes('不一致')));

    // 运行中的服务默认拒绝恢复
    const mock = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    const mockPort = mock.address().port;
    const busyConfig = {
      ...config,
      services: config.services.map((s) =>
        s.id === 'favour-sync' ? { ...s, healthUrl: `http://127.0.0.1:${mockPort}/api/health` } : s,
      ),
    };
    await assert.rejects(
      () =>
        restoreBackup({
          snapshotDir: state.oneDriveSnapshot,
          config: busyConfig,
          only: ['favour-sync'],
          preRestore: false,
        }),
      /仍在运行/,
    );
    await new Promise((resolve) => mock.close(resolve));
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('备份：保留策略（本地份数与 OneDrive 日/周/月）', () => {
  const dir = tempDir();
  try {
    for (let i = 1; i <= 4; i++) {
      const name = `2026120${i}-030000`;
      fs.mkdirSync(path.join(dir, name), { recursive: true });
      writeJson(path.join(dir, name, 'manifest.json'), { version: 1, files: [] });
    }
    const deletedLocal = pruneLocalSnapshots(dir, 2);
    assert.equal(deletedLocal.length, 2);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['20261203-030000', '20261204-030000']);

    const cloud = tempDir();
    try {
      const names = [];
      for (let i = 0; i < 45; i++) {
        const d = new Date(2026, 10, 1 + i, 3, 30, 0);
        const p = (n) => String(n).padStart(2, '0');
        const name = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
        names.push(name);
        fs.mkdirSync(path.join(cloud, name), { recursive: true });
        writeJson(path.join(cloud, name, 'manifest.json'), { version: 1, files: [] });
      }
      const removed = pruneCloudSnapshots(cloud, { daily: 14, weekly: 8, monthly: 6 });
      const remaining = fs.readdirSync(cloud).sort();
      assert.ok(removed.length > 0);
      assert.ok(remaining.length < names.length);
      for (const recent of names.slice(-14)) {
        assert.ok(remaining.includes(recent), `最近 14 天应保留：${recent}`);
      }
    } finally {
      fs.rmSync(cloud, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
