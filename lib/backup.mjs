import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { ROOT, VERSION } from './config.mjs';

const SNAPSHOT_RE = /^\d{8}-\d{6}(?:-\d+)?$/;

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

export function stamp(d = new Date()) {
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

function parseSnapshotDate(name) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(name);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

function dayKey(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function weekKey(d) {
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const offset = (monday.getDay() + 6) % 7;
  monday.setDate(monday.getDate() - offset);
  return dayKey(monday);
}

function monthKey(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function copyTree(src, dest, filter) {
  if (!fs.existsSync(src)) return;
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src).sort()) {
      const srcPath = path.join(src, name);
      if (filter && !filter(name, srcPath)) continue;
      copyTree(srcPath, path.join(dest, name), filter);
    }
    return;
  }
  if (stat.isFile()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function walkFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function relPosix(from, to) {
  return path.relative(from, to).split(path.sep).join('/');
}

function uniqueDir(parent, name) {
  let candidate = path.join(parent, name);
  for (let n = 1; fs.existsSync(candidate); n++) candidate = path.join(parent, `${name}-${n}`);
  return candidate;
}

function sqliteSnapshot(sourceDb, targetFile) {
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  const db = new DatabaseSync(sourceDb);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('VACUUM INTO ?').run(targetFile);
  } finally {
    db.close();
  }
  const checkDb = new DatabaseSync(targetFile, { readOnly: true });
  try {
    const row = checkDb.prepare('PRAGMA integrity_check').get();
    const value = row && (row.integrity_check ?? row['integrity_check']);
    if (value !== 'ok') throw new Error(`SQLite 快照校验失败：${value}`);
  } finally {
    checkDb.close();
  }
}

function sqliteIntegrity(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('PRAGMA integrity_check').get();
    return row && (row.integrity_check ?? row['integrity_check']);
  } finally {
    db.close();
  }
}

export function serviceDataTargets(service) {
  const env = service.env || {};
  if (service.kind === 'favour') {
    return { type: 'favour', dir: env.FAVOUR_SYNC_DIR || path.join(service.dir, 'data') };
  }
  if (service.kind === 'zeno') {
    const dataDir = env.ZENO_SYNC_DIR || path.join(service.dir, 'data');
    return { type: 'sqlite', dbPath: env.DB_PATH || path.join(dataDir, 'zeno.db'), tokenFile: path.join(dataDir, 'token.txt') };
  }
  if (service.kind === 'exam') {
    return { type: 'exam', dir: env.EXAM_DATA_DIR || path.join(service.dir, 'data') };
  }
  if (service.kind === 'relay') {
    return { type: 'relay', dir: env.RELAY_DATA_DIR || path.join(service.dir, 'data') };
  }
  return { type: 'dir', dir: path.join(service.dir, 'data') };
}

export function readBackupState(backup) {
  try {
    return JSON.parse(fs.readFileSync(backup.stateFile, 'utf8'));
  } catch {
    return null;
  }
}

function writeBackupState(backup, state) {
  fs.mkdirSync(path.dirname(backup.stateFile), { recursive: true });
  const tmp = `${backup.stateFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, backup.stateFile);
}

export function snapshotNames(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          SNAPSHOT_RE.test(entry.name) &&
          fs.existsSync(path.join(dir, entry.name, 'manifest.json')),
      )
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

export function pruneLocalSnapshots(dir, keep) {
  const names = snapshotNames(dir);
  const deleted = [];
  for (const name of names.slice(Math.max(0, keep))) {
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    deleted.push(name);
  }
  return deleted;
}

export function pruneCloudSnapshots(dir, { daily = 14, weekly = 8, monthly = 6, keepRecent = 3 } = {}) {
  const names = snapshotNames(dir);
  const seenDays = new Set();
  const seenWeeks = new Set();
  const seenMonths = new Set();
  const keep = new Set();
  let index = 0;
  for (const name of names) {
    const date = parseSnapshotDate(name);
    if (!date) continue;
    let shouldKeep = index < keepRecent;
    index += 1;
    const dk = dayKey(date);
    if (!seenDays.has(dk)) {
      seenDays.add(dk);
      if (seenDays.size <= daily) shouldKeep = true;
    }
    const wk = weekKey(date);
    if (!seenWeeks.has(wk)) {
      seenWeeks.add(wk);
      if (seenWeeks.size <= weekly) shouldKeep = true;
    }
    const mk = monthKey(date);
    if (!seenMonths.has(mk)) {
      seenMonths.add(mk);
      if (seenMonths.size <= monthly) shouldKeep = true;
    }
    if (shouldKeep) keep.add(name);
  }
  const deleted = [];
  for (const name of names) {
    if (keep.has(name)) continue;
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    deleted.push(name);
  }
  return deleted;
}

export function verifyManifest(snapshotDir) {
  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(snapshotDir, 'manifest.json'), 'utf8'));
  } catch (error) {
    return { ok: false, errors: [`读取 manifest 失败：${error.message}`], manifest: null };
  }
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  for (const entry of files) {
    const rel = String(entry.path || '');
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) {
      errors.push(`非法文件路径：${rel}`);
      continue;
    }
    const file = path.join(snapshotDir, ...rel.split('/'));
    if (!fs.existsSync(file)) {
      errors.push(`缺少文件：${rel}`);
      continue;
    }
    const stat = fs.statSync(file);
    if (Number(entry.size) !== stat.size) {
      errors.push(`大小不一致：${rel}`);
      continue;
    }
    if (entry.sha256 && sha256File(file) !== entry.sha256) errors.push(`校验和不一致：${rel}`);
  }
  return { ok: errors.length === 0, errors, manifest };
}

function makeLog(backup, echo = console.log) {
  fs.mkdirSync(path.dirname(backup.logFile), { recursive: true });
  return (message) => {
    const line = `${new Date().toISOString()} ${message}`;
    try {
      fs.appendFileSync(backup.logFile, line + '\n', 'utf8');
    } catch {
      /* 日志写失败不影响主流程 */
    }
    echo(line);
  };
}

/**
 * 生成一份备份快照：各服务按类型导出（JSON 目录直接复制、SQLite 用 VACUUM INTO），
 * 写入 manifest + sha256，可选复制到 OneDrive 备份目录，并按保留策略清理旧快照。
 */
export function createBackup({ config, now = new Date(), toOneDrive = true, log = () => {} } = {}) {
  if (!config) throw new Error('createBackup 需要 config');
  const { platform, services, backup, configFile, localFile } = config;
  const snapName = stamp(now);
  fs.mkdirSync(backup.dir, { recursive: true });
  const snapDir = uniqueDir(backup.dir, snapName);
  const actualName = path.basename(snapDir);
  const serviceSummaries = [];
  const notes = [];
  let manifestWritten = false;

  try {
    fs.mkdirSync(snapDir, { recursive: true });

    // 平台配置与可选敏感文件
    const platformDir = path.join(snapDir, 'platform');
    fs.mkdirSync(platformDir, { recursive: true });
    if (fs.existsSync(configFile)) fs.copyFileSync(configFile, path.join(platformDir, 'services.json'));
    const localSource = localFile || path.join(ROOT, 'services.local.json');
    if (fs.existsSync(localSource)) fs.copyFileSync(localSource, path.join(platformDir, 'services.local.json'));
    if (backup.includeTokens && platform.tokenFile && fs.existsSync(platform.tokenFile)) {
      fs.copyFileSync(platform.tokenFile, path.join(platformDir, 'token.txt'));
    }
    if (backup.includeLogs) {
      const logDir = path.dirname(platform.logFile);
      for (const name of fs.readdirSync(logDir).filter((f) => f.endsWith('.log')).sort()) {
        const src = path.join(logDir, name);
        try {
          if (fs.statSync(src).isFile()) {
            fs.mkdirSync(path.join(snapDir, 'logs'), { recursive: true });
            fs.copyFileSync(src, path.join(snapDir, 'logs', name));
          }
        } catch {
          /* 忽略读不到的日志 */
        }
      }
    }

    // 各 sync 服务
    for (const service of services) {
      const target = serviceDataTargets(service);
      const destDir = path.join(snapDir, service.id);
      let files = 0;
      let bytes = 0;
      let source = '';
      let note = '';

      if (target.type === 'relay') {
        source = target.dir;
        note = '临时中转数据（可能含密钥）不纳入云备份';
        notes.push(`${service.id}: ${note}`);
      } else if (target.type === 'favour') {
        source = target.dir;
        if (fs.existsSync(target.dir)) {
          copyTree(target.dir, destDir, (name, full) => {
            if (name === 'backups' || name === 'profiles-test') return false;
            if (name.endsWith('.tmp')) return false;
            if (name === 'token.txt' && !backup.includeTokens) return false;
            return fs.statSync(full).isFile() || fs.lstatSync(full).isDirectory();
          });
          note = 'JSON 目录（含收藏、解析规则与范围规则；排除 backups/，令牌默认排除）';
        } else note = '数据目录不存在，已跳过';
      } else if (target.type === 'sqlite') {
        source = target.dbPath;
        if (fs.existsSync(target.dbPath)) {
          sqliteSnapshot(target.dbPath, path.join(destDir, 'zeno.db'));
          if (backup.includeTokens && fs.existsSync(target.tokenFile)) {
            fs.copyFileSync(target.tokenFile, path.join(destDir, 'token.txt'));
          }
          note = 'SQLite VACUUM INTO 一致性快照（不复制 WAL/SHM）';
        } else note = '数据库不存在，已跳过';
      } else if (target.type === 'exam') {
        source = target.dir;
        if (fs.existsSync(target.dir)) {
          fs.mkdirSync(destDir, { recursive: true });
          for (const name of fs.readdirSync(target.dir).sort()) {
            if (name === 'daily.json' || name.endsWith('.tmp')) continue;
            if (name === 'token.txt' && !backup.includeTokens) continue;
            const full = path.join(target.dir, name);
            if (fs.statSync(full).isFile()) fs.copyFileSync(full, path.join(destDir, name));
          }
          note = '进度文件（daily.json 为派生缓存，不备份）';
        } else note = '数据目录不存在，已跳过';
      } else {
        source = target.dir;
        if (fs.existsSync(target.dir)) {
          copyTree(target.dir, destDir, (name) => !(name === 'token.txt' && !backup.includeTokens) && !name.endsWith('.tmp'));
          note = '通用数据目录';
        } else note = '数据目录不存在，已跳过';
      }

      for (const file of walkFiles(destDir)) {
        files += 1;
        bytes += fs.statSync(file).size;
      }
      serviceSummaries.push({ id: service.id, kind: service.kind, source, files, bytes, note });
      if (note.includes('跳过')) notes.push(`${service.id}: ${note}`);
      if (service.kind === 'relay') log(`${service.id}: ${note}`);
    }

    // 生成 manifest（列出快照内除 manifest 外全部文件 + sha256）
    const manifestFiles = walkFiles(snapDir)
      .map((file) => {
        const stat = fs.statSync(file);
        return { path: relPosix(snapDir, file), size: stat.size, sha256: sha256File(file) };
      })
      .sort((a, b) => a.path.localeCompare(b.path));
    const totalBytes = manifestFiles.reduce((sum, f) => sum + f.size, 0);
    const manifest = {
      version: 1,
      createdAt: now.toISOString(),
      snapshot: actualName,
      platform: { id: platform.id, version: VERSION },
      host: os.hostname(),
      includeTokens: backup.includeTokens,
      includeLogs: backup.includeLogs,
      services: serviceSummaries,
      files: manifestFiles,
    };
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    manifestWritten = true;

    // 本地保留策略
    const deletedLocal = pruneLocalSnapshots(backup.dir, backup.keepLocal);
    if (deletedLocal.length) log(`本地清理 ${deletedLocal.length} 份旧快照：${deletedLocal.join(', ')}`);

    // 复制到 OneDrive（只新增快照目录，不改旧文件）
    let oneDriveSnapshot = null;
    if (toOneDrive && backup.oneDriveDir) {
      fs.mkdirSync(backup.oneDriveDir, { recursive: true });
      const cloudDir = uniqueDir(backup.oneDriveDir, actualName);
      fs.cpSync(snapDir, cloudDir, { recursive: true });
      const deletedCloud = pruneCloudSnapshots(backup.oneDriveDir, {
        daily: backup.keepDaily,
        weekly: backup.keepWeekly,
        monthly: backup.keepMonthly,
      });
      if (deletedCloud.length) log(`OneDrive 清理 ${deletedCloud.length} 份旧快照：${deletedCloud.join(', ')}`);
      oneDriveSnapshot = cloudDir;
      log(`已复制到 OneDrive：${cloudDir}`);
    } else if (toOneDrive) {
      log('未配置 OneDrive 备份目录，仅保留本地快照');
    }

    return {
      ok: true,
      snapshot: actualName,
      snapshotDir: snapDir,
      oneDriveDir: backup.oneDriveDir || null,
      oneDriveSnapshot,
      files: manifestFiles.length,
      bytes: totalBytes,
      durationMs: 0,
      services: serviceSummaries,
      notes,
      manifest,
    };
  } catch (error) {
    if (!manifestWritten) {
      try {
        fs.rmSync(snapDir, { recursive: true, force: true });
      } catch {
        /* 保留半成品也无妨 */
      }
    }
    throw error;
  }
}

export function runBackup({ config, now = new Date(), toOneDrive = true, echo = console.log } = {}) {
  if (!config) throw new Error('runBackup 需要 config');
  const { backup } = config;
  const log = makeLog(backup, echo);
  const started = Date.now();
  try {
    const result = createBackup({ config, now, toOneDrive, log });
    result.durationMs = Date.now() - started;
    const state = {
      lastRun: now.toISOString(),
      ok: true,
      snapshot: result.snapshot,
      snapshotDir: result.snapshotDir,
      oneDriveDir: result.oneDriveDir,
      oneDriveSnapshot: result.oneDriveSnapshot,
      files: result.files,
      bytes: result.bytes,
      durationMs: result.durationMs,
      services: result.services.map((s) => ({ id: s.id, kind: s.kind, files: s.files, bytes: s.bytes })),
      error: null,
    };
    writeBackupState(backup, state);
    log(
      `备份完成 snapshot=${result.snapshot} files=${result.files} bytes=${result.bytes} 耗时=${result.durationMs}ms` +
        (result.oneDriveSnapshot ? ` onedrive=${result.oneDriveSnapshot}` : ''),
    );
    return { ...result, state };
  } catch (error) {
    const state = {
      lastRun: now.toISOString(),
      ok: false,
      snapshot: null,
      snapshotDir: null,
      oneDriveDir: backup.oneDriveDir || null,
      oneDriveSnapshot: null,
      files: 0,
      bytes: 0,
      durationMs: Date.now() - started,
      services: [],
      error: String(error.message || error),
    };
    try {
      writeBackupState(backup, state);
    } catch {
      /* ignore */
    }
    log(`备份失败：${error.message}`);
    throw error;
  }
}

export function listSnapshots(config) {
  const { backup } = config;
  const describe = (dir) =>
    snapshotNames(dir).map((name) => {
      const full = path.join(dir, name);
      let manifest = null;
      try {
        manifest = JSON.parse(fs.readFileSync(path.join(full, 'manifest.json'), 'utf8'));
      } catch {
        /* ignore */
      }
      let bytes = 0;
      try {
        bytes = walkFiles(full).reduce((sum, f) => sum + fs.statSync(f).size, 0);
      } catch {
        /* ignore */
      }
      return { name, dir: full, createdAt: manifest?.createdAt || null, files: manifest?.files?.length || 0, bytes };
    });
  return {
    localDir: backup.dir,
    local: describe(backup.dir),
    oneDriveDir: backup.oneDriveDir || null,
    oneDrive: backup.oneDriveDir ? describe(backup.oneDriveDir) : [],
  };
}

async function isReachable(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

function prunePreRestoreDirs(dir, keep = 3) {
  try {
    const names = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^pre-restore-\d{8}-\d{6}(?:-\d+)?$/.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const name of names.slice(Math.max(0, keep))) {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
  } catch {
    /* 清理失败不影响恢复 */
  }
}

function preRestoreSnapshot({ config, selected, stampName, log }) {
  const { backup, services, configFile, localFile } = config;
  const dir = path.join(backup.dir, `pre-restore-${stampName}`);
  fs.mkdirSync(dir, { recursive: true });
  prunePreRestoreDirs(backup.dir, 3);
  if (selected.includes('platform')) {
    const pdir = path.join(dir, 'platform');
    fs.mkdirSync(pdir, { recursive: true });
    if (fs.existsSync(configFile)) fs.copyFileSync(configFile, path.join(pdir, 'services.json'));
    const localSource = localFile || path.join(ROOT, 'services.local.json');
    if (fs.existsSync(localSource)) fs.copyFileSync(localSource, path.join(pdir, 'services.local.json'));
  }
  for (const service of services) {
    if (!selected.includes(service.id)) continue;
    const target = serviceDataTargets(service);
    const dest = path.join(dir, service.id);
    try {
      if (target.type === 'favour' || target.type === 'exam' || target.type === 'dir') {
        if (fs.existsSync(target.dir)) {
          copyTree(target.dir, dest, (name) => name !== 'backups' && !name.endsWith('.tmp'));
        }
      } else if (target.type === 'sqlite') {
        if (fs.existsSync(target.dbPath)) sqliteSnapshot(target.dbPath, path.join(dest, 'zeno.db'));
      }
    } catch (error) {
      log(`恢复前备份 ${service.id} 失败（继续恢复）：${error.message}`);
    }
  }
  return dir;
}

export async function restoreBackup({
  snapshotDir,
  config,
  only = null,
  force = false,
  preRestore = true,
  log = () => {},
} = {}) {
  if (!config) throw new Error('restoreBackup 需要 config');
  if (!snapshotDir) throw new Error('缺少快照目录');
  const dir = path.resolve(snapshotDir);
  const verified = verifyManifest(dir);
  if (!verified.ok) {
    if (!force) throw new Error(`快照校验失败：\n${verified.errors.join('\n')}`);
    log(`快照校验存在 ${verified.errors.length} 项问题，--force 继续恢复`);
  }
  const manifest = verified.manifest;

  const allIds = [...config.services.map((s) => s.id), 'platform'];
  let selected = allIds;
  if (only) {
    const wanted = Array.isArray(only) ? only : String(only).split(',').map((s) => s.trim()).filter(Boolean);
    for (const id of wanted) {
      if (!allIds.includes(id)) throw new Error(`未知服务：${id}`);
    }
    selected = wanted;
  }

  const running = [];
  for (const service of config.services) {
    if (!selected.includes(service.id)) continue;
    if (await isReachable(service.healthUrl)) running.push(service.id);
    if (service.kind === 'zeno' && service.healthUrl !== 'http://127.0.0.1:8788/api/health') {
      if (await isReachable('http://127.0.0.1:8788/api/health')) running.push('zeno(full:8788)');
    }
  }
  if (running.length && !force) {
    throw new Error(`以下服务仍在运行，请先停止后再恢复：${running.join(', ')}（或加 --force）`);
  }
  if (running.length) log(`警告：以下服务仍在运行，--force 继续恢复：${running.join(', ')}`);

  const started = Date.now();
  let preRestoreDir = null;
  if (preRestore) {
    preRestoreDir = preRestoreSnapshot({ config, selected, stampName: stamp(), log });
    log(`恢复前现场已保存到：${preRestoreDir}`);
  }

  const restored = [];
  try {
    for (const id of selected) {
      if (id === 'platform') {
        const pdir = path.join(dir, 'platform');
        if (!fs.existsSync(pdir)) {
          log('快照中没有 platform 配置，跳过');
          continue;
        }
        if (fs.existsSync(path.join(pdir, 'services.json'))) fs.copyFileSync(path.join(pdir, 'services.json'), config.configFile);
        const localTarget = config.localFile || path.join(ROOT, 'services.local.json');
        if (fs.existsSync(path.join(pdir, 'services.local.json'))) {
          fs.copyFileSync(path.join(pdir, 'services.local.json'), localTarget);
        }
        if (fs.existsSync(path.join(pdir, 'token.txt')) && config.platform.tokenFile) {
          fs.mkdirSync(path.dirname(config.platform.tokenFile), { recursive: true });
          fs.copyFileSync(path.join(pdir, 'token.txt'), config.platform.tokenFile);
        }
        restored.push(id);
        continue;
      }

      const service = config.services.find((s) => s.id === id);
      const src = path.join(dir, id);
      if (!fs.existsSync(src)) {
        log(`快照中没有 ${id} 的数据，跳过`);
        continue;
      }
      const target = serviceDataTargets(service);

      if (target.type === 'favour') {
        fs.mkdirSync(target.dir, { recursive: true });
        for (const name of fs.readdirSync(target.dir)) {
          if (name === 'token.txt' || name === 'backups') continue;
          fs.rmSync(path.join(target.dir, name), { recursive: true, force: true });
        }
        copyTree(src, target.dir);
        const storageFile = path.join(target.dir, 'storage.json');
        if (fs.existsSync(storageFile)) {
          try {
            const storage = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
            storage.profilesDir = path.join(target.dir, 'profiles');
            fs.writeFileSync(storageFile, JSON.stringify(storage, null, 2), 'utf8');
          } catch {
            /* storage.json 损坏就保持原样 */
          }
        }
        fs.mkdirSync(path.join(target.dir, 'profiles'), { recursive: true });
      } else if (target.type === 'sqlite') {
        const srcDb = path.join(src, 'zeno.db');
        if (!fs.existsSync(srcDb)) {
          log(`快照中没有 ${id} 的数据库，跳过`);
          continue;
        }
        fs.mkdirSync(path.dirname(target.dbPath), { recursive: true });
        for (const suffix of ['', '-wal', '-shm']) {
          fs.rmSync(target.dbPath + suffix, { force: true });
        }
        fs.copyFileSync(srcDb, target.dbPath);
        const integrity = sqliteIntegrity(target.dbPath);
        if (integrity !== 'ok') throw new Error(`恢复后的 SQLite 校验失败：${integrity}`);
        if (fs.existsSync(path.join(src, 'token.txt'))) {
          fs.mkdirSync(path.dirname(target.tokenFile), { recursive: true });
          fs.copyFileSync(path.join(src, 'token.txt'), target.tokenFile);
        }
      } else if (target.type === 'exam') {
        fs.mkdirSync(target.dir, { recursive: true });
        fs.rmSync(path.join(target.dir, 'progress.json'), { force: true });
        fs.rmSync(path.join(target.dir, 'daily.json'), { force: true });
        copyTree(src, target.dir, (name) => name !== 'daily.json' && !name.endsWith('.tmp'));
      } else {
        fs.mkdirSync(target.dir, { recursive: true });
        for (const name of fs.readdirSync(target.dir)) {
          if (name === 'token.txt') continue;
          fs.rmSync(path.join(target.dir, name), { recursive: true, force: true });
        }
        copyTree(src, target.dir);
      }
      restored.push(id);
    }
  } catch (error) {
    error.message = `恢复中断：${error.message}（恢复前现场：${preRestoreDir || '未创建'}）`;
    throw error;
  }

  return {
    ok: true,
    snapshotDir: dir,
    restored,
    preRestoreDir,
    durationMs: Date.now() - started,
    manifest,
  };
}
