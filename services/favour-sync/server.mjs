import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'public');
const DATA_DIR = process.env.FAVOUR_SYNC_DIR || path.join(HERE, 'data');
const PORT = Number(process.env.PORT || 8789);
const HOST = process.env.HOST || '127.0.0.1';

fs.mkdirSync(DATA_DIR, { recursive: true });

const TOKEN_FILE = path.join(DATA_DIR, 'token.txt');
const ITEMS_FILE = path.join(DATA_DIR, 'items.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const STORAGE_FILE = path.join(DATA_DIR, 'storage.json');
const SYNC_STATE_FILE = path.join(DATA_DIR, 'sync-state.json');
const PRIVACY_FILE = path.join(DATA_DIR, 'privacy.json');
const REVISION_FILE = path.join(DATA_DIR, 'revision.json');
const DELETED_PROFILES_FILE = path.join(DATA_DIR, 'deleted-profiles.json');
const TOMBSTONE_LEDGER_FILE = path.join(DATA_DIR, 'tombstone-ledger.json');
const DEFAULT_PROFILES_DIR = path.join(DATA_DIR, 'profiles');
/** 每次覆盖快照前留一份备份，滚动保留最近这些份。 */
const KEEP_BACKUPS = 10;
/** 播放次数幂等请求记录：保留 30 天，最多 2000 条，随快照原子落盘。 */
const OPEN_COUNT_REQUEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OPEN_COUNT_REQUEST_MAX = 2000;

function parseTtlDays(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** 删除墓碑生命周期：活动墓碑默认保留 90 天，清理后进入紧凑账本再拦截旧设备 180 天。 */
const TOMBSTONE_TTL_DAYS = parseTtlDays(process.env.FAVOUR_TOMBSTONE_TTL_DAYS, 90);
const TOMBSTONE_TTL_MS = TOMBSTONE_TTL_DAYS * 24 * 60 * 60 * 1000;
const TOMBSTONE_LEDGER_TTL_DAYS = parseTtlDays(process.env.FAVOUR_TOMBSTONE_LEDGER_TTL_DAYS, 180);
const TOMBSTONE_LEDGER_TTL_MS = TOMBSTONE_LEDGER_TTL_DAYS * 24 * 60 * 60 * 1000;
const TOMBSTONE_GC_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 设备 ID 由 App 侧生成（十六进制摘要），只允许安全字符，避免路径穿越。 */
const PROFILE_ID = /^[a-z0-9]{8,64}$/i;

/** 静态目录里的文件任何人不经令牌就能下载，数据目录绝不能落进去。 */
function isInsidePublic(dir) {
  const resolved = path.resolve(dir);
  return resolved === PUBLIC_DIR || resolved.startsWith(PUBLIC_DIR + path.sep);
}

/** 偏好数据的存放目录可在网页上改，改完立即切换，不用重启。 */
let profilesDir = DEFAULT_PROFILES_DIR;
try {
  const stored = JSON.parse(fs.readFileSync(STORAGE_FILE, 'utf8'));
  const candidate = typeof stored?.profilesDir === 'string' ? stored.profilesDir.trim() : '';
  if (candidate && path.isAbsolute(candidate)) {
    if (isInsidePublic(candidate)) {
      console.error(`[storage] 配置的目录 ${candidate} 在公开访问范围内，退回默认目录`);
    } else {
      profilesDir = path.resolve(candidate);
    }
  }
} catch {
  // 没配置过就用默认目录
}
fs.mkdirSync(profilesDir, { recursive: true });

/** 按「作品」共享的字幕（正文 + 样式），跨设备通用，与按设备的偏好分开存。 */
const SUBTITLES_DIR = path.join(DATA_DIR, 'subtitles');
fs.mkdirSync(SUBTITLES_DIR, { recursive: true });
const HIGHLIGHTS_DIR = path.join(DATA_DIR, 'highlights');
fs.mkdirSync(HIGHLIGHTS_DIR, { recursive: true });
/** 跨设备续播进度：按作品 hash 存一条，和高光同口径（服务端看不到番号）。 */
const PROGRESS_DIR = path.join(DATA_DIR, 'progress');
fs.mkdirSync(PROGRESS_DIR, { recursive: true });

let token = (process.env.FAVOUR_TOKEN || '').trim();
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

let snapshot = { schemaVersion: 1, updatedAt: 0, items: [], actressAvatars: {}, actressMeta: {}, parserRules: [], settings: { whitelist: [] } };

function normalizeSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  if (!Array.isArray(raw.parserRules)) raw.parserRules = [];
  if (!raw.settings || typeof raw.settings !== 'object' || Array.isArray(raw.settings)) raw.settings = {};
  if (!Array.isArray(raw.settings.whitelist)) raw.settings.whitelist = [];
  return raw;
}
/** 主文件损坏且没有可用备份时置 true：拒绝读写，保住损坏现场等人来修。 */
let itemsBroken = false;

function parseSnapshotFile(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || !Array.isArray(parsed.items)) throw new Error('invalid snapshot');
  return parsed;
}

function backupFilesNewestFirst() {
  try {
    return fs.readdirSync(BACKUP_DIR)
      .filter((name) => /^items-\d+\.json$/.test(name))
      .sort()
      .reverse()
      .map((name) => path.join(BACKUP_DIR, name));
  } catch {
    return [];
  }
}

if (fs.existsSync(ITEMS_FILE)) {
  try {
    snapshot = parseSnapshotFile(ITEMS_FILE);
  } catch {
    // 损坏不能静默当首次运行：先试最近的备份，全不行就锁住等手动处理
    let recovered = false;
    for (const file of backupFilesNewestFirst()) {
      try {
        const data = parseSnapshotFile(file);
        fs.copyFileSync(file, ITEMS_FILE);
        snapshot = data;
        recovered = true;
        console.error(`[recovery] items.json 损坏，已从备份恢复：${file}`);
        break;
      } catch {
        // 这份备份也不行，试下一份
      }
    }
    if (!recovered) {
      itemsBroken = true;
      console.error('[recovery] items.json 损坏且没有可用备份，已拒绝收藏读写，请手动检查数据目录');
    }
  }
}
snapshot = normalizeSnapshot(snapshot);

/**
 * 服务器生成的全局单调递增修订号：快照、最爱、高光、进度、字幕写入都从这里分配，
 * 客户端用已知修订号做乐观并发校验，避免依赖各设备系统时间。
 */
let serverRevision = Number(snapshot?.revision) || 0;
/** revision.json 存在但损坏/不可读时锁住写入，避免悄悄从更小修订号重新开始。 */
let revisionBroken = false;
{
  let raw = null;
  try {
    raw = fs.readFileSync(REVISION_FILE, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      revisionBroken = true;
      console.error(`[revision] 读取 revision.json 失败，已拒绝写操作: ${error?.message || error}`);
    }
  }
  if (raw !== null) {
    try {
      const stored = JSON.parse(raw);
      const value = Number(stored?.revision);
      if (!Number.isFinite(value) || value < 0) throw new Error('revision 字段非法');
      serverRevision = Math.max(serverRevision, Math.trunc(value));
    } catch (error) {
      revisionBroken = true;
      console.error(`[revision] revision.json 损坏，已拒绝写操作以避免修订号回退: ${error?.message || error}`);
    }
  }
}

/**
 * 分配并落盘修订号。写盘失败必须抛出错误，不能只改内存继续写入；
 * 调用方通过 allocateRevisionOrReply 把失败明确返回给客户端。
 */
function allocateRevision() {
  if (revisionBroken) throw new Error('revision.json 损坏或不可读，已拒绝写入');
  const next = Math.max(serverRevision, Number(snapshot?.revision) || 0) + 1;
  writeJsonAtomic(REVISION_FILE, { revision: next });
  serverRevision = next;
  return next;
}

function allocateRevisionOrReply(res) {
  try {
    return allocateRevision();
  } catch (error) {
    console.error(`[revision] 修订号写盘失败，已拒绝本次写入: ${error?.message || error}`);
    json(res, 500, {
      error: '修订号写盘失败，已拒绝本次写入',
      code: 'revision_persist_failed',
      detail: error?.message || '',
    });
    return null;
  }
}

function recordRevision(record) {
  const raw = record && typeof record === 'object' ? record.revision : record;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** 乐观并发校验：客户端带 baseRevision 时才检查，旧客户端不带保持兼容。 */
function parseBaseRevision(payload) {
  if (!payload || payload.baseRevision === undefined || payload.baseRevision === null) {
    return { provided: false, value: null, valid: true };
  }
  const value = Number(payload.baseRevision);
  if (!Number.isFinite(value) || value < 0) {
    return { provided: true, value: null, valid: false };
  }
  return { provided: true, value: Math.trunc(value), valid: true };
}

function revisionConflict(res, datatype, revision, extra = {}) {
  json(res, 409, {
    error: '数据版本冲突：服务器已有更新版本，请先拉取合并后再重试',
    code: 'revision_conflict',
    conflict: true,
    datatype,
    revision,
    ...extra,
  });
}

/** 网页上删除过的设备：tombstone 挡住 App 下次同步时把设备悄悄重建。 */
let deletedProfiles = {};
try {
  const stored = JSON.parse(fs.readFileSync(DELETED_PROFILES_FILE, 'utf8'));
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [id, at] of Object.entries(stored)) {
      if (PROFILE_ID.test(id) && Number(at) > 0) deletedProfiles[id] = Number(at);
    }
  }
} catch {
  // 没删除过设备就没有这个文件
}

function saveDeletedProfiles() {
  const tmp = DELETED_PROFILES_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(deletedProfiles, null, 2), 'utf8');
  fs.renameSync(tmp, DELETED_PROFILES_FILE);
}

/**
 * 过期墓碑账本：活动墓碑（字幕/高光/进度的删除记录与设备删除墓碑）超过保留期被清理后，
 * 在紧凑账本里继续保留 key 与删除版本，用来拦截离线很久的旧设备把已删除内容重新上传。
 * 账本本身超过 FAVOUR_TOMBSTONE_LEDGER_TTL_DAYS 后才彻底遗忘该 key。
 */
function cleanLedgerEntry(kind, key, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const positive = (value) => {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
  };
  const revision = Number(raw.revision);
  if (!Number.isFinite(revision) || revision < 0) return null;
  const entry = {
    key,
    deleted: true,
    deletedAt: positive(raw.deletedAt),
    clientUpdatedAt: positive(raw.clientUpdatedAt),
    revision: Math.trunc(revision),
    updatedAt: positive(raw.updatedAt),
    purgedAt: positive(raw.purgedAt),
  };
  if (kind === 'highlights') entry.at = 0;
  if (kind === 'progress') {
    entry.position = 0;
    const duration = Number(raw.duration);
    entry.duration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  }
  return entry;
}

function cleanLedgerSection(kind, raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!PROFILE_ID.test(key)) continue;
    const entry = cleanLedgerEntry(kind, key, value);
    if (entry) out[key] = entry;
  }
  return out;
}

let tombstoneLedger = { subtitles: {}, highlights: {}, progress: {} };
try {
  const stored = JSON.parse(fs.readFileSync(TOMBSTONE_LEDGER_FILE, 'utf8'));
  tombstoneLedger = {
    subtitles: cleanLedgerSection('subtitles', stored?.subtitles),
    highlights: cleanLedgerSection('highlights', stored?.highlights),
    progress: cleanLedgerSection('progress', stored?.progress),
  };
} catch (error) {
  if (error?.code !== 'ENOENT') {
    console.error(`[tombstone] 读取墓碑账本失败，按空账本继续: ${error?.message || error}`);
  }
}

function saveTombstoneLedger() {
  const tmp = TOMBSTONE_LEDGER_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(tombstoneLedger, null, 2), 'utf8');
  fs.renameSync(tmp, TOMBSTONE_LEDGER_FILE);
}

function ledgerSection(kind) {
  if (!tombstoneLedger[kind] || typeof tombstoneLedger[kind] !== 'object') {
    tombstoneLedger[kind] = {};
  }
  return tombstoneLedger[kind];
}

function maxMs(...values) {
  let max = 0;
  for (const value of values) {
    const num = Number(value);
    if (Number.isFinite(num) && num > max) max = Math.trunc(num);
  }
  return max;
}

/** 清理超过保留期的删除墓碑并写入账本；保留期内墓碑、正常数据与干净模式数据不动。 */
function runTombstoneGc(now = Date.now()) {
  const result = {
    at: now,
    ttlDays: TOMBSTONE_TTL_DAYS,
    ledgerTtlDays: TOMBSTONE_LEDGER_TTL_DAYS,
    skipped: false,
    removed: { subtitles: 0, highlights: 0, progress: 0, deletedProfiles: 0 },
    ledgerPruned: 0,
  };
  if (cleanMode) {
    result.skipped = true;
    return result;
  }
  if (TOMBSTONE_TTL_MS <= 0) return result;

  let ledgerChanged = false;
  const purgeLedger = (kind) => {
    if (TOMBSTONE_LEDGER_TTL_MS <= 0) return;
    const section = ledgerSection(kind);
    for (const [key, entry] of Object.entries(section)) {
      if (entry.purgedAt > 0 && now - entry.purgedAt >= TOMBSTONE_LEDGER_TTL_MS) {
        delete section[key];
        result.ledgerPruned += 1;
        ledgerChanged = true;
      }
    }
  };
  purgeLedger('subtitles');
  purgeLedger('highlights');
  purgeLedger('progress');

  // 字幕墓碑
  try {
    const names = fs.readdirSync(SUBTITLES_DIR).filter((name) => name.endsWith('.json'));
    for (const name of names) {
      const key = name.slice(0, -'.json'.length);
      const data = readSubtitle(key);
      if (!isSubtitleDeleted(data)) continue;
      const versionMs = maxMs(data.deletedAt, data.clientUpdatedAt, data.updatedAt);
      if (versionMs <= 0 || now - versionMs < TOMBSTONE_TTL_MS) continue;
      ledgerSection('subtitles')[key] = cleanLedgerEntry('subtitles', key, {
        deletedAt: data.deletedAt,
        clientUpdatedAt: subtitleModifiedAt(data),
        revision: recordRevision(data),
        updatedAt: data.updatedAt,
        purgedAt: now,
      });
      ledgerChanged = true;
      try {
        fs.unlinkSync(subtitleFile(key));
        result.removed.subtitles += 1;
      } catch (error) {
        console.error(`[tombstone] 清理字幕墓碑失败 ${key}: ${error?.message || error}`);
      }
    }
  } catch (error) {
    console.error(`[tombstone] 扫描字幕墓碑失败: ${error?.message || error}`);
  }

  // 高光墓碑（at=0）
  try {
    const names = fs.readdirSync(HIGHLIGHTS_DIR).filter((name) => name.endsWith('.json'));
    for (const name of names) {
      const key = name.slice(0, -'.json'.length);
      const data = readHighlight(key);
      if (!data || Number(data.at) !== 0) continue;
      const versionMs = maxMs(data.updatedAt, data.clientUpdatedAt);
      if (versionMs <= 0 || now - versionMs < TOMBSTONE_TTL_MS) continue;
      ledgerSection('highlights')[key] = cleanLedgerEntry('highlights', key, {
        clientUpdatedAt: data.clientUpdatedAt,
        revision: recordRevision(data),
        updatedAt: data.updatedAt,
        purgedAt: now,
      });
      ledgerChanged = true;
      try {
        fs.unlinkSync(highlightFile(key));
        result.removed.highlights += 1;
      } catch (error) {
        console.error(`[tombstone] 清理高光墓碑失败 ${key}: ${error?.message || error}`);
      }
    }
  } catch (error) {
    console.error(`[tombstone] 扫描高光墓碑失败: ${error?.message || error}`);
  }

  // 进度清除墓碑（position=0）
  try {
    const names = fs.readdirSync(PROGRESS_DIR).filter((name) => name.endsWith('.json'));
    for (const name of names) {
      const key = name.slice(0, -'.json'.length);
      const data = readProgress(key);
      if (!data || !(Number(data.position) <= 0)) continue;
      const versionMs = maxMs(data.updatedAt, data.clientUpdatedAt);
      if (versionMs <= 0 || now - versionMs < TOMBSTONE_TTL_MS) continue;
      ledgerSection('progress')[key] = cleanLedgerEntry('progress', key, {
        clientUpdatedAt: data.clientUpdatedAt,
        revision: recordRevision(data),
        updatedAt: data.updatedAt,
        duration: data.duration,
        purgedAt: now,
      });
      ledgerChanged = true;
      try {
        fs.unlinkSync(progressFile(key));
        result.removed.progress += 1;
      } catch (error) {
        console.error(`[tombstone] 清理进度墓碑失败 ${key}: ${error?.message || error}`);
      }
    }
  } catch (error) {
    console.error(`[tombstone] 扫描进度墓碑失败: ${error?.message || error}`);
  }

  // 设备删除墓碑：超过保留期后遗忘，旧设备重新上线会被当作全新设备注册
  let deletedChanged = false;
  for (const [id, at] of Object.entries(deletedProfiles)) {
    if (Number(at) > 0 && now - Number(at) >= TOMBSTONE_TTL_MS) {
      delete deletedProfiles[id];
      result.removed.deletedProfiles += 1;
      deletedChanged = true;
    }
  }
  if (deletedChanged) saveDeletedProfiles();

  if (ledgerChanged) saveTombstoneLedger();
  const removedTotal = Object.values(result.removed).reduce((sum, value) => sum + value, 0);
  if (removedTotal > 0 || result.ledgerPruned > 0) {
    console.log(
      `[tombstone] gc removed subtitles=${result.removed.subtitles} highlights=${result.removed.highlights} ` +
        `progress=${result.removed.progress} profiles=${result.removed.deletedProfiles} ledgerPruned=${result.ledgerPruned}`,
    );
  }
  return result;
}

function autoRunTombstoneGc() {
  try {
    runTombstoneGc();
  } catch (error) {
    console.error(`[tombstone] 自动清理失败: ${error?.message || error}`);
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function security(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function stripBase(pathname) {
  if (pathname === '/favour') return '/';
  if (pathname.startsWith('/favour/')) return pathname.slice('/favour'.length);
  return pathname;
}

function authOk(req) {
  const header = req.headers.authorization || '';
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!given || !token) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req, limit = 8 * 1024 * 1024) {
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

function cleanUrl(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

/** 播放次数：只允许非负整数，上限 100 万，避免脏数据把排序撑爆。 */
function clampPlayCount(value) {
  const count = Math.trunc(Number(value));
  if (!Number.isFinite(count) || count <= 0) return 0;
  return Math.min(count, 1_000_000);
}

/** 客户端改动时间（毫秒），非法或缺失按 0 处理，兼容旧数据。 */
function cleanTimestamp(value) {
  const stamp = Math.trunc(Number(value));
  return Number.isFinite(stamp) && stamp > 0 ? stamp : 0;
}

function cleanItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = cleanUrl(raw.url);
  if (!url) return null;

  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((tag) => typeof tag === 'string').map((tag) => tag.trim()).filter(Boolean).slice(0, 50)
    : [];
  const extras = Array.isArray(raw.extras)
    ? raw.extras
        .filter((extra) => extra && typeof extra.value === 'string' && extra.value.trim())
        .map((extra) => ({
          key: String(extra.key || ''),
          label: String(extra.label || extra.key || ''),
          value: String(extra.value).slice(0, 2000),
        }))
        .slice(0, 50)
    : [];
  const cover =
    typeof raw.cover === 'string' && /^(https?:|data:image\/)/i.test(raw.cover)
      ? raw.cover.slice(0, 200000)
      : '';
  const source =
    raw.source && typeof raw.source === 'object' && raw.source.name
      ? { id: String(raw.source.id || ''), name: String(raw.source.name) }
      : null;

  return {
    id: typeof raw.id === 'string' ? raw.id : crypto.randomUUID(),
    url,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 1000) : '',
    tags,
    favorite: raw.favorite === true,
    // 最爱字段单独带改动时间（旧客户端兼容）与服务端修订号（新客户端冲突检测）
    favoriteUpdatedAt: cleanTimestamp(raw.favoriteUpdatedAt),
    favoriteRevision: recordRevision(raw.favoriteRevision),
    watched: raw.watched === true,
    lastOpenedAt: Number(raw.lastOpenedAt) || 0,
    openCount: clampPlayCount(raw.openCount),
    openCountRevision: recordRevision(raw.openCountRevision),
    extras,
    cover,
    source,
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

function cleanAvatars(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  let count = 0;
  for (const [name, url] of Object.entries(raw)) {
    if (count >= 500) break;
    const key = String(name || '').trim().toLowerCase();
    if (!key || typeof url !== 'string') continue;
    if (!/^https?:\/\//i.test(url) && !/^data:image\//i.test(url)) continue;
    out[key] = url.slice(0, 200000);
    count += 1;
  }
  return out;
}

function cleanActressMeta(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  let count = 0;
  for (const [name, value] of Object.entries(raw)) {
    if (count >= 500) break;
    const key = String(name || '').trim().toLowerCase();
    if (!key || !value || typeof value !== 'object') continue;
    const favorite = value.favorite === true;
    const order = Math.max(0, Math.min(9999, Math.trunc(Number(value.order)) || 0));
    if (!favorite && !order) continue;
    out[key] = { favorite, order };
    count += 1;
  }
  return out;
}

/** 站点解析规则：保留规则对象本身，限制条数与单条/总大小，避免脏数据撑爆快照 */
function cleanParserRules(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  let bytes = 0;
  for (const entry of raw) {
    if (out.length >= 500) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    let text;
    try {
      text = JSON.stringify(entry);
    } catch {
      continue;
    }
    if (!text || text.length > 200 * 1024) continue;
    if (bytes + text.length > 2 * 1024 * 1024) break;
    bytes += text.length;
    out.push(JSON.parse(text));
  }
  return out;
}

/** 收藏范围规则（whitelist）：只收字符串、去重、限制条数与长度 */
function cleanWhitelist(raw) {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray(raw.whitelist)
      ? raw.whitelist
      : [];
  const out = [];
  const seen = new Set();
  for (const value of list) {
    if (out.length >= 2000) break;
    if (typeof value !== 'string') continue;
    const rule = value.trim().slice(0, 500);
    if (!rule || seen.has(rule)) continue;
    seen.add(rule);
    out.push(rule);
  }
  return out;
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** 清理播放次数幂等请求记录：字段非法直接丢弃，避免把坏数据写回快照。 */
function cleanOpenCountRequests(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || !key || key.length > 200) continue;
    if (!value || typeof value !== 'object') continue;
    const id = typeof value.id === 'string' ? value.id : '';
    const delta = Math.trunc(Number(value.delta));
    const openCount = Math.trunc(Number(value.openCount));
    const openCountRevision = Math.trunc(Number(value.openCountRevision));
    const updatedAt = Math.trunc(Number(value.updatedAt));
    if (!id || !Number.isFinite(delta) || delta < 1) continue;
    if (!Number.isFinite(openCount) || openCount < 0) continue;
    if (!Number.isFinite(openCountRevision) || openCountRevision < 0) continue;
    out[key] = {
      id,
      delta,
      openCount,
      openCountRevision,
      updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0,
    };
  }
  return out;
}

function pruneOpenCountRequests(raw, now = Date.now()) {
  const map = cleanOpenCountRequests(raw);
  const entries = Object.entries(map)
    .filter(([, value]) => value.updatedAt <= 0 || now - value.updatedAt <= OPEN_COUNT_REQUEST_TTL_MS)
    .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
    .slice(-OPEN_COUNT_REQUEST_MAX);
  const out = {};
  for (const [key, value] of entries) out[key] = value;
  return out;
}

function writeSnapshot(
  items,
  actressAvatars = {},
  actressMeta = {},
  revision = Number(snapshot?.revision) || 0,
  parserRules = Array.isArray(snapshot?.parserRules) ? snapshot.parserRules : [],
  whitelist = snapshot?.settings && Array.isArray(snapshot.settings.whitelist) ? snapshot.settings.whitelist : [],
  openCountRequests = snapshot?.openCountRequests || {},
) {
  // 先备份再覆盖：备份失败就中止，宁可这次同步报错也不丢唯一一份数据
  if (fs.existsSync(ITEMS_FILE)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.copyFileSync(ITEMS_FILE, path.join(BACKUP_DIR, `items-${Date.now()}.json`));
    for (const file of backupFilesNewestFirst().slice(KEEP_BACKUPS)) {
      try {
        fs.unlinkSync(file);
      } catch {
        // 旧备份删不掉不影响主流程
      }
    }
  }
  const next = {
    schemaVersion: 1,
    revision: Number.isFinite(Number(revision)) ? Math.trunc(Number(revision)) : 0,
    updatedAt: Date.now(),
    items,
    actressAvatars,
    actressMeta,
    parserRules,
    settings: { whitelist },
    openCountRequests: cleanOpenCountRequests(openCountRequests),
  };
  writeJsonAtomic(ITEMS_FILE, next);
  snapshot = next;
  touchSynced();
}

/**
 * 任何一次写入（收藏快照或设备偏好）都算「同步过一次」，
 * 网页顶部的「同步于」显示的是这个时间，而不是只有快照的时间。
 */
let lastSyncedAt = 0;
try {
  const state = JSON.parse(fs.readFileSync(SYNC_STATE_FILE, 'utf8'));
  lastSyncedAt = Number(state?.syncedAt) || 0;
} catch {
  // 没记录就用快照时间兜底
}
if (!lastSyncedAt) lastSyncedAt = snapshot.updatedAt || 0;

function touchSynced() {
  lastSyncedAt = Date.now();
  try {
    fs.writeFileSync(SYNC_STATE_FILE, JSON.stringify({ syncedAt: lastSyncedAt }), 'utf8');
  } catch {
    // 写不了不影响主流程
  }
}

/**
 * 全局干净模式：开启后所有读取端都看不到收藏和设备偏好。
 * 数据仍留在服务端，只是不再对外暴露，关闭开关即可恢复。
 */
let cleanMode = false;
try {
  const stored = JSON.parse(fs.readFileSync(PRIVACY_FILE, 'utf8'));
  cleanMode = stored?.cleanMode === true;
} catch {
  // 默认不开启
}

function setCleanMode(value) {
  cleanMode = value === true;
  try {
    fs.writeFileSync(PRIVACY_FILE, JSON.stringify({ cleanMode }), 'utf8');
  } catch {
    // 写不了不影响本次生效
  }
  console.log(`[privacy] clean mode ${cleanMode ? 'on' : 'off'}`);
  return cleanMode;
}

/**
 * 干净模式统一写保护：所有用户数据写入接口（自动同步写入以及设备管理等人工操作）
 * 都返回同一个 403 响应，服务端已有数据保持原样。只有 PUT /api/privacy 可以关闭它。
 */
const CLEAN_MODE_MESSAGE = '干净模式下已暂停同步写入，关闭干净模式后恢复';

function rejectCleanMode(res) {
  json(res, 403, {
    error: CLEAN_MODE_MESSAGE,
    code: 'clean_mode',
    cleanMode: true,
  });
}

function profileFile(id) {
  return path.join(profilesDir, `${id}.json`);
}

function readProfile(id) {
  try {
    return JSON.parse(fs.readFileSync(profileFile(id), 'utf8'));
  } catch {
    return null;
  }
}

function writeProfile(id, label, settings, schemaVersion, customLabel = '') {
  const existing = readProfile(id);
  const next = {
    schemaVersion,
    deviceId: id,
    label,
    // 网页上改的名字优先级更高，App 重新上传时不会把自定义名冲掉
    customLabel: existing?.customLabel || customLabel || '',
    updatedAt: Date.now(),
    settings,
  };
  const file = profileFile(id);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  touchSynced();
  return next;
}

function profileSummary(id) {
  const data = readProfile(id);
  if (!data) return null;
  let sizeBytes = 0;
  try {
    sizeBytes = fs.statSync(profileFile(id)).size;
  } catch {
    sizeBytes = 0;
  }
  return {
    deviceId: id,
    label: typeof data.label === 'string' ? data.label : '',
    customLabel: typeof data.customLabel === 'string' ? data.customLabel : '',
    displayLabel:
      (typeof data.customLabel === 'string' && data.customLabel) ||
      (typeof data.label === 'string' && data.label) ||
      id.slice(0, 8),
    updatedAt: Number(data.updatedAt) || 0,
    sizeBytes,
  };
}

function listProfiles() {
  let names = [];
  try {
    names = fs.readdirSync(profilesDir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const summary = profileSummary(name.slice(0, -'.json'.length));
    if (summary) out.push(summary);
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

function subtitleFile(key) {
  return path.join(SUBTITLES_DIR, `${key}.json`);
}

function readSubtitle(key) {
  try {
    return JSON.parse(fs.readFileSync(subtitleFile(key), 'utf8'));
  } catch {
    return null;
  }
}

/** 旧字幕文件没有这些字段时按正常记录处理；删除记录是逻辑墓碑。 */
function isSubtitleDeleted(data) {
  return Boolean(data && data.deleted === true);
}

function subtitleModifiedAt(data) {
  const client = Number(data?.clientUpdatedAt);
  if (Number.isFinite(client) && client > 0) return Math.trunc(client);
  const deleted = Number(data?.deletedAt);
  if (Number.isFinite(deleted) && deleted > 0) return Math.trunc(deleted);
  const updated = Number(data?.updatedAt);
  return Number.isFinite(updated) && updated > 0 ? Math.trunc(updated) : 0;
}

function subtitleSummary(key, data) {
  if (isSubtitleDeleted(data)) {
    // 删除墓碑也进清单，客户端同步时才能识别远端删除并清理本地旧字幕
    return {
      key,
      name: '',
      updatedAt: Number(data.updatedAt) || 0,
      clientUpdatedAt: subtitleModifiedAt(data),
      revision: recordRevision(data),
      textLen: 0,
      style: {},
      deleted: true,
      deletedAt: Number(data.deletedAt) || 0,
    };
  }
  return {
    key,
    name: typeof data.name === 'string' ? data.name : '',
    updatedAt: Number(data.updatedAt) || 0,
    clientUpdatedAt: subtitleModifiedAt(data),
    revision: recordRevision(data),
    textLen: typeof data.text === 'string' ? data.text.length : 0,
    style: data.style && typeof data.style === 'object' ? data.style : {},
    deleted: false,
    deletedAt: 0,
  };
}

function writeSubtitleRecord(key, record) {
  writeJsonAtomic(subtitleFile(key), record);
  touchSynced();
  return record;
}

/**
 * 字幕索引：只返回摘要，不带正文。
 * 客户端点同步时先拿这份清单，再按需拉正文，避免一次传几个 MB。
 * 已删除的字幕以墓碑摘要返回（deleted: true），正文永远不会下发。
 */
function listSubtitles() {
  let names = [];
  try {
    names = fs.readdirSync(SUBTITLES_DIR).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const key = name.slice(0, -'.json'.length);
    const data = readSubtitle(key);
    if (!data) continue;
    out.push(subtitleSummary(key, data));
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

// ---- 高光时刻 ----
// 每条作品只存一条：key = SHA256(基础编号) 前 24 位，由客户端算好。
// at=0 是删除标记（墓碑），这样另一台设备拉到后能按时间戳决定要不要删本地记录。

function highlightFile(key) {
  return path.join(HIGHLIGHTS_DIR, `${key}.json`);
}

function readHighlight(key) {
  try {
    return JSON.parse(fs.readFileSync(highlightFile(key), 'utf8'));
  } catch {
    return null;
  }
}

function listHighlights() {
  let names = [];
  try {
    names = fs.readdirSync(HIGHLIGHTS_DIR).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const data = readHighlight(name.slice(0, -'.json'.length));
    if (data) out.push({ ...data, revision: recordRevision(data) });
  }
  return out.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
}

function progressFile(key) {
  return path.join(PROGRESS_DIR, `${key}.json`);
}

function readProgress(key) {
  try {
    return JSON.parse(fs.readFileSync(progressFile(key), 'utf8'));
  } catch {
    return null;
  }
}

function listProgress() {
  let names = [];
  try {
    names = fs.readdirSync(PROGRESS_DIR).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const data = readProgress(name.slice(0, -'.json'.length));
    if (data) out.push({ ...data, revision: recordRevision(data) });
  }
  return out.sort((a, b) => (Number(b.clientUpdatedAt) || 0) - (Number(a.clientUpdatedAt) || 0));
}

/**
 * 字幕样式只做宽松校验、基本透传：字段名与 App 端 SubtitleStyleCodec 对齐
 * （offset/size/color/bg/bold/pos），范围校验由 App 端 decode 时兜底。
 */
function cleanSubtitleStyle(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (typeof raw.offset === 'number') out.offset = raw.offset;
  if (typeof raw.size === 'number') out.size = raw.size;
  if (typeof raw.color === 'number') out.color = raw.color;
  if (typeof raw.bg === 'number') out.bg = raw.bg;
  if (typeof raw.bold === 'boolean') out.bold = raw.bold;
  if (typeof raw.pos === 'number') out.pos = raw.pos;
  return out;
}

/** 允许改目录，但要挡住明显会出事的目标：相对路径、盘符根、系统目录。 */
function assertSafeDir(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) throw Object.assign(new Error('目录不能为空'), { status: 400 });
  if (!path.isAbsolute(value)) {
    throw Object.assign(new Error('必须是绝对路径'), { status: 400 });
  }
  const resolved = path.resolve(value);
  if (path.dirname(resolved) === resolved) {
    throw Object.assign(new Error('不能直接用磁盘根目录'), { status: 400 });
  }
  if (isInsidePublic(resolved)) {
    throw Object.assign(new Error('这个目录里的文件会被网页公开下载，换一个'), { status: 400 });
  }
  const blocked =
    process.platform === 'win32'
      ? [
          /^[a-z]:\\windows(\\|$)/i,
          /^[a-z]:\\program files( \(x86\))?(\\|$)/i,
          /^[a-z]:\\programdata(\\|$)/i,
          /^[a-z]:\\\$recycle\.bin(\\|$)/i,
        ]
      : [
          /^\/etc(\/|$)/,
          /^\/usr(\/|$)/,
          /^\/bin(\/|$)/,
          /^\/sbin(\/|$)/,
          /^\/(proc|sys|dev)(\/|$)/,
        ];
  if (blocked.some((pattern) => pattern.test(resolved))) {
    throw Object.assign(new Error('这是系统目录，换一个'), { status: 400 });
  }
  return resolved;
}

/** 复制过去并核对数量；删源由调用方在配置落盘之后做，任何一步失败都保留原目录。 */
function migrateProfiles(target) {
  const source = path.resolve(profilesDir);
  if (source === target) return [];

  let names = [];
  try {
    names = fs.readdirSync(source).filter((name) => name.endsWith('.json'));
  } catch {
    names = [];
  }

  fs.mkdirSync(target, { recursive: true });
  const existing = fs.readdirSync(target).filter((name) => name.endsWith('.json'));
  if (existing.length > 0) {
    throw Object.assign(new Error('目标目录里已经有设备文件，换个空目录'), { status: 409 });
  }

  for (const name of names) {
    fs.copyFileSync(path.join(source, name), path.join(target, name));
  }

  const copied = fs.readdirSync(target).filter((name) => name.endsWith('.json')).length;
  if (copied < names.length) {
    throw Object.assign(new Error('复制不完整，已保留原目录'), { status: 500 });
  }
  return names;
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
  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  });
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

async function handleRequest(req, res) {
  security(res);
  cors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = stripBase(url.pathname);

  if (pathname === '/api/privacy') {
    if (!authOk(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    if (req.method === 'GET') {
      json(res, 200, { cleanMode });
      return;
    }
    if (req.method === 'PUT') {
      let payload;
      try {
        payload = JSON.parse(await readBody(req, 8 * 1024));
      } catch (error) {
        json(res, error.status || 400, { error: 'invalid json' });
        return;
      }
      const next = setCleanMode(payload?.cleanMode === true);
      json(res, 200, { ok: true, cleanMode: next });
      return;
    }
    json(res, 405, { error: 'method not allowed' });
    return;
  }

  if (pathname === '/api/health') {
    json(res, 200, {
      ok: !itemsBroken && !revisionBroken,
      revision: Number(snapshot.revision) || 0,
      serverRevision,
      revisionBroken,
      updatedAt: snapshot.updatedAt,
      syncedAt: lastSyncedAt,
      count: snapshot.items.length,
    });
    return;
  }

  // 局部更新收藏条目的喜爱状态。App 在播放页/详情页点爱心时用，
  // 只改单个字段、保留其它字段，避免整份快照覆盖掉其它设备期间的新收藏。
  if (pathname === '/api/items/favorite') {
    if (!authOk(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    if (itemsBroken) {
      json(res, 503, { error: '服务端收藏文件损坏且无可用备份，已拒绝读写' });
      return;
    }
    if (cleanMode) {
      // 干净模式：写入端也一律拒绝，避免留下使用痕迹
      rejectCleanMode(res);
      return;
    }
    if (req.method !== 'PATCH') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }
    let payload;
    try {
      payload = JSON.parse(await readBody(req, 8 * 1024));
    } catch (error) {
      json(res, error.status || 400, { error: 'invalid json' });
      return;
    }
    const id = typeof payload?.id === 'string' ? payload.id : '';
    if (!id || typeof payload?.favorite !== 'boolean') {
      json(res, 400, { error: 'id 与 favorite(bool) 必填' });
      return;
    }
    const index = snapshot.items.findIndex((item) => item.id === id);
    if (index < 0) {
      json(res, 404, { error: 'item not found' });
      return;
    }
    const current = snapshot.items[index];
    const storedStamp = cleanTimestamp(current.favoriteUpdatedAt);
    const currentFavoriteRevision = recordRevision(current.favoriteRevision);
    const baseCheck = parseBaseRevision(payload);
    if (!baseCheck.valid) {
      json(res, 400, { error: 'baseRevision 非法' });
      return;
    }
    const rawStamp = Number(payload?.clientUpdatedAt);
    // 新客户端带改动时间，大的赢；旧客户端不带时用服务端接收时间，保持兼容
    let stamp = Number.isFinite(rawStamp) && rawStamp > 0 ? Math.trunc(rawStamp) : Date.now();

    if (baseCheck.provided) {
      // 新协议：服务器修订号是权威，客户端基于旧修订号写入直接返回明确冲突
      if (baseCheck.value !== currentFavoriteRevision) {
        revisionConflict(res, 'favorite', currentFavoriteRevision, {
          id,
          favorite: current.favorite === true,
          favoriteUpdatedAt: storedStamp,
          favoriteRevision: currentFavoriteRevision,
          updatedAt: snapshot.updatedAt,
        });
        return;
      }
    } else if (storedStamp > stamp) {
      // 旧客户端兼容路径：按客户端时间戳裁决
      json(res, 200, {
        ok: true,
        skipped: true,
        id,
        favorite: current.favorite === true,
        favoriteUpdatedAt: storedStamp,
        favoriteRevision: currentFavoriteRevision,
        updatedAt: snapshot.updatedAt,
      });
      return;
    }

    if (current.favorite === payload.favorite && (baseCheck.provided || storedStamp === stamp)) {
      json(res, 200, {
        ok: true,
        id,
        favorite: payload.favorite,
        favoriteUpdatedAt: storedStamp,
        favoriteRevision: currentFavoriteRevision,
        updatedAt: snapshot.updatedAt,
      });
      return;
    }
    const nextFavoriteRevision = allocateRevisionOrReply(res);
    if (nextFavoriteRevision === null) return;
    if (!baseCheck.provided) stamp = Math.max(stamp, storedStamp);
    const items = snapshot.items.slice();
    items[index] = {
      ...current,
      favorite: payload.favorite,
      favoriteUpdatedAt: stamp,
      favoriteRevision: nextFavoriteRevision,
    };
    writeSnapshot(items, snapshot.actressAvatars, snapshot.actressMeta);
    console.log(`[sync] ${new Date().toISOString()} favorite ${id}=${payload.favorite}`);
    json(res, 200, {
      ok: true,
      id,
      favorite: payload.favorite,
      favoriteUpdatedAt: stamp,
      favoriteRevision: nextFavoriteRevision,
      updatedAt: snapshot.updatedAt,
    });
    return;
  }

  // 播放次数用增量累加，不用写入总数：两端同时 +1 不会互相覆盖。
  // 扩展的全量 PUT 会保留服务端已有的计数（见 PUT 分支），所以这里才是唯一写入口。
  if (pathname === '/api/items/open-count') {
    if (!authOk(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    if (itemsBroken) {
      json(res, 503, { error: '服务端收藏文件损坏且无可用备份，已拒绝读写' });
      return;
    }
    if (cleanMode) {
      rejectCleanMode(res);
      return;
    }
    if (req.method !== 'PATCH') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }
    let payload;
    try {
      payload = JSON.parse(await readBody(req, 8 * 1024));
    } catch (error) {
      json(res, error.status || 400, { error: 'invalid json' });
      return;
    }
    const id = typeof payload?.id === 'string' ? payload.id : '';
    const delta = Math.trunc(Number(payload?.delta));
    if (!id || !Number.isFinite(delta) || delta < 1 || delta > 100) {
      json(res, 400, { error: 'id 与 delta(1..100) 必填' });
      return;
    }
    let requestId = '';
    if (payload && payload.requestId !== undefined && payload.requestId !== null) {
      if (typeof payload.requestId !== 'string') {
        json(res, 400, { error: 'requestId 必须为字符串' });
        return;
      }
      requestId = payload.requestId.trim();
      if (!requestId || requestId.length > 200) {
        json(res, 400, { error: 'requestId 非法' });
        return;
      }
    }
    const seenRequests = cleanOpenCountRequests(snapshot.openCountRequests);
    if (requestId && seenRequests[requestId]) {
      const seen = seenRequests[requestId];
      if (seen.id !== id || seen.delta !== delta) {
        json(res, 409, {
          error: 'requestId 已被其它增量请求使用',
          code: 'request_id_reused',
          requestId,
        });
        return;
      }
      // 幂等重放：响应丢失后重试直接返回第一次的结果，不重复累加
      json(res, 200, {
        ok: true,
        id: seen.id,
        openCount: seen.openCount,
        openCountRevision: seen.openCountRevision,
        updatedAt: seen.updatedAt,
        requestId,
        replayed: true,
      });
      return;
    }
    const index = snapshot.items.findIndex((item) => item.id === id);
    if (index < 0) {
      json(res, 404, { error: 'item not found' });
      return;
    }
    const openCount = clampPlayCount((snapshot.items[index].openCount || 0) + delta);
    const nextOpenCountRevision = allocateRevisionOrReply(res);
    if (nextOpenCountRevision === null) return;
    const now = Date.now();
    let nextRequests = seenRequests;
    if (requestId) {
      nextRequests = pruneOpenCountRequests(
        {
          ...seenRequests,
          [requestId]: {
            id,
            delta,
            openCount,
            openCountRevision: nextOpenCountRevision,
            updatedAt: now,
          },
        },
        now,
      );
    }
    const items = snapshot.items.slice();
    items[index] = {
      ...items[index],
      openCount,
      openCountRevision: nextOpenCountRevision,
    };
    writeSnapshot(
      items,
      snapshot.actressAvatars,
      snapshot.actressMeta,
      Number(snapshot?.revision) || 0,
      Array.isArray(snapshot?.parserRules) ? snapshot.parserRules : [],
      snapshot?.settings && Array.isArray(snapshot.settings.whitelist) ? snapshot.settings.whitelist : [],
      nextRequests,
    );
    console.log(`[sync] ${new Date().toISOString()} play ${id}=${openCount}${requestId ? ` req=${requestId}` : ''}`);
    json(res, 200, {
      ok: true,
      id,
      openCount,
      openCountRevision: nextOpenCountRevision,
      updatedAt: snapshot.updatedAt,
      ...(requestId ? { requestId, replayed: false } : {}),
    });
    return;
  }

  if (pathname === '/api/items') {
    if (!authOk(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    if (itemsBroken) {
      json(res, 503, { error: '服务端收藏文件损坏且无可用备份，已拒绝读写，请手动检查数据目录' });
      return;
    }
    if (req.method === 'GET') {
      if (cleanMode) {
        // 干净模式：内容照旧存在，但谁也读不到
        json(res, 200, {
          schemaVersion: 1,
          revision: Number(snapshot.revision) || 0,
          updatedAt: snapshot.updatedAt,
          syncedAt: lastSyncedAt,
          items: [],
          actressAvatars: {},
          actressMeta: {},
          parserRules: [],
          settings: { whitelist: [] },
          cleanMode: true,
        });
        return;
      }
      const publicSnapshot = { ...snapshot };
      delete publicSnapshot.openCountRequests;
      json(res, 200, {
        ...publicSnapshot,
        revision: Number(snapshot.revision) || 0,
        syncedAt: lastSyncedAt,
        cleanMode,
      });
      return;
    }
    if (req.method === 'PUT') {
      if (cleanMode) {
        rejectCleanMode(res);
        return;
      }
      let payload;
      try {
        payload = JSON.parse(await readBody(req));
      } catch (error) {
        json(res, error.status || 400, { error: 'invalid json' });
        return;
      }
      if (!payload || !Array.isArray(payload.items)) {
        json(res, 400, { error: 'items must be an array' });
        return;
      }
      const baseCheck = parseBaseRevision(payload);
      if (!baseCheck.valid) {
        json(res, 400, { error: 'baseRevision 非法' });
        return;
      }
      const currentSnapshotRevision = Number(snapshot.revision) || 0;
      if (baseCheck.provided && baseCheck.value !== currentSnapshotRevision) {
        // 新协议：旧设备基于过期修订号提交完整快照，明确返回冲突而不是静默覆盖
        revisionConflict(res, 'snapshot', currentSnapshotRevision, {
          serverRevision,
          updatedAt: snapshot.updatedAt,
          count: snapshot.items.length,
        });
        return;
      }
      const seen = new Set();
      const items = [];
      for (const raw of payload.items.slice(0, 20000)) {
        const item = cleanItem(raw);
        if (!item || seen.has(item.url)) continue;
        seen.add(item.url);
        items.push(item);
      }
      // 播放次数由 PATCH /api/items/open-count 独占写入；
      // 最爱由 PATCH /api/items/favorite 独占写入。
      // 扩展的全量 PUT 只能更新其它字段，已存在条目必须保留服务端已确认的
      // 计数与最爱（含改动时间），否则其它设备的局部修改会被旧快照覆盖。
      // 新条目没有服务端历史，可以带上初始计数和初始最爱。
      const previous = new Map();
      for (const item of snapshot.items) {
        const entry = {
          openCount: item.openCount || 0,
          openCountRevision: recordRevision(item.openCountRevision),
          favorite: item.favorite === true,
          favoriteUpdatedAt: cleanTimestamp(item.favoriteUpdatedAt),
          favoriteRevision: recordRevision(item.favoriteRevision),
        };
        if (item.id) previous.set(`id:${item.id}`, entry);
        previous.set(`url:${item.url}`, entry);
      }
      for (const item of items) {
        const prev =
          (item.id ? previous.get(`id:${item.id}`) : undefined) ?? previous.get(`url:${item.url}`);
        if (prev) {
          item.openCount = prev.openCount;
          item.openCountRevision = prev.openCountRevision;
          item.favorite = prev.favorite;
          item.favoriteUpdatedAt = prev.favoriteUpdatedAt;
          item.favoriteRevision = prev.favoriteRevision;
        }
      }
      // 全量推送是覆盖式的：一次误推空列表就能清空整个收藏，必须显式确认
      if (items.length === 0 && snapshot.items.length > 0 && payload.allowEmpty !== true) {
        json(res, 409, {
          error: `拒绝用空列表覆盖现有 ${snapshot.items.length} 条收藏；确认清空请带 allowEmpty:true`,
        });
        return;
      }
      // 显式确认清空时额外留一份不会被滚动清理的「清空前快照」备份
      let preClearBackup = '';
      if (items.length === 0 && snapshot.items.length > 0) {
        try {
          fs.mkdirSync(BACKUP_DIR, { recursive: true });
          preClearBackup = `items-before-clear-${Date.now()}.json`;
          writeJsonAtomic(path.join(BACKUP_DIR, preClearBackup), snapshot);
        } catch {
          preClearBackup = '';
        }
      }
      // 规则字段：旧客户端不带这些字段时保留服务端已有规则；显式传空数组才清空
      const nextParserRules =
        payload.parserRules === undefined
          ? Array.isArray(snapshot.parserRules)
            ? snapshot.parserRules
            : []
          : cleanParserRules(payload.parserRules);
      const nextWhitelist =
        payload.settings === undefined && payload.whitelist === undefined
          ? snapshot.settings && Array.isArray(snapshot.settings.whitelist)
            ? snapshot.settings.whitelist
            : []
          : cleanWhitelist(payload.settings !== undefined ? payload.settings : payload.whitelist);
      const nextSnapshotRevision = allocateRevisionOrReply(res);
      if (nextSnapshotRevision === null) return;
      writeSnapshot(
        items,
        cleanAvatars(payload.actressAvatars),
        cleanActressMeta(payload.actressMeta),
        nextSnapshotRevision,
        nextParserRules,
        nextWhitelist,
      );
      console.log(
        `[sync] ${new Date().toISOString()} stored ${items.length} items, ${nextParserRules.length} parserRules, ${nextWhitelist.length} whitelist`,
      );
      json(res, 200, {
        ok: true,
        count: items.length,
        revision: nextSnapshotRevision,
        ...(preClearBackup ? { preClearBackup } : {}),
        updatedAt: snapshot.updatedAt,
      });
      return;
    }
    json(res, 405, { error: 'method not allowed' });
    return;
  }

  if (pathname === '/api/profiles' || pathname.startsWith('/api/profiles/')) {
    if (!authOk(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }

    if (pathname === '/api/profiles') {
      if (req.method !== 'GET') {
        json(res, 405, { error: 'method not allowed' });
        return;
      }
      const deleted = Object.entries(deletedProfiles)
        .map(([deviceId, deletedAt]) => ({ deviceId, deletedAt }))
        .sort((a, b) => b.deletedAt - a.deletedAt);
      json(res, 200, {
        profiles: cleanMode ? [] : listProfiles(),
        deleted: cleanMode ? [] : deleted,
      });
      return;
    }

    const rest = pathname.slice('/api/profiles/'.length);
    const [rawId, action = ''] = rest.split('/');
    const id = decodeURIComponent(rawId || '').trim();
    if (!PROFILE_ID.test(id)) {
      json(res, 400, { error: 'invalid device id' });
      return;
    }

    if (action === 'copy') {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' });
        return;
      }
      if (cleanMode) {
        rejectCleanMode(res);
        return;
      }
      let payload;
      try {
        payload = JSON.parse(await readBody(req, 8 * 1024));
      } catch (error) {
        json(res, error.status || 400, { error: 'invalid json' });
        return;
      }
      const target = String(payload?.targetDeviceId || '').trim();
      if (!PROFILE_ID.test(target)) {
        json(res, 400, { error: 'invalid target device id' });
        return;
      }
      if (deletedProfiles[target]) {
        json(res, 410, { error: '目标设备已被删除，先在「已删除的设备」里恢复它' });
        return;
      }
      if (target === id) {
        json(res, 400, { error: 'source and target are the same' });
        return;
      }
      const source = readProfile(id);
      if (!source) {
        json(res, 404, { error: 'source profile not found' });
        return;
      }
      const existed = readProfile(target);
      if (!existed) {
        // 目标设备可能是全新的，允许创建，但要有明确标记
        console.log(`[profile] copy ${id} -> ${target} (new)`);
      }
      const saved = writeProfile(
        target,
        existed?.label || '',
        source.settings,
        source.schemaVersion || 1,
        existed?.customLabel || '',
      );
      json(res, 200, { ok: true, deviceId: target, updatedAt: saved.updatedAt });
      return;
    }

    if (action === 'revive') {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' });
        return;
      }
      if (cleanMode) {
        rejectCleanMode(res);
        return;
      }
      if (deletedProfiles[id]) {
        delete deletedProfiles[id];
        saveDeletedProfiles();
        console.log(`[profile] ${new Date().toISOString()} revived ${id}`);
      }
      json(res, 200, { ok: true, deviceId: id });
      return;
    }

    if (action) {
      json(res, 404, { error: 'not found' });
      return;
    }

    if (req.method === 'GET') {
      if (cleanMode) {
        json(res, 404, { error: 'not found' });
        return;
      }
      const profile = readProfile(id);
      if (!profile) {
        json(res, 404, { error: 'not found' });
        return;
      }
      json(res, 200, profile);
      return;
    }

    if (req.method === 'PUT') {
      if (cleanMode) {
        rejectCleanMode(res);
        return;
      }
      if (deletedProfiles[id]) {
        // 网页上删掉的设备不能被 App 的下次同步悄悄重建
        console.log(`[profile] ${new Date().toISOString()} blocked recreation of deleted ${id}`);
        json(res, 410, { error: '该设备已在网页上删除；如需重新同步，请在设备页恢复' });
        return;
      }
      let payload;
      try {
        payload = JSON.parse(await readBody(req, 512 * 1024));
      } catch (error) {
        json(res, error.status || 400, { error: 'invalid json' });
        return;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        json(res, 400, { error: 'payload must be an object' });
        return;
      }
      const settings = payload.settings;
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        json(res, 400, { error: 'settings must be an object' });
        return;
      }
      const label =
        typeof payload.label === 'string' ? payload.label.slice(0, 80) : '';
      const schemaVersion = Math.trunc(Number(payload.schemaVersion)) || 1;
      const saved = writeProfile(id, label, settings, schemaVersion);
      console.log(`[profile] ${new Date().toISOString()} saved ${id} (${label})`);
      json(res, 200, { ok: true, deviceId: id, updatedAt: saved.updatedAt });
      return;
    }

    if (req.method === 'PATCH') {
      if (cleanMode) {
        rejectCleanMode(res);
        return;
      }
      let payload;
      try {
        payload = JSON.parse(await readBody(req, 8 * 1024));
      } catch (error) {
        json(res, error.status || 400, { error: 'invalid json' });
        return;
      }
      const existing = readProfile(id);
      if (!existing) {
        json(res, 404, { error: 'not found' });
        return;
      }
      const customLabel =
        typeof payload?.customLabel === 'string' ? payload.customLabel.trim().slice(0, 40) : '';
      existing.customLabel = customLabel;
      const file = profileFile(id);
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(existing, null, 2), 'utf8');
      fs.renameSync(tmp, file);
      console.log(`[profile] ${new Date().toISOString()} renamed ${id} -> ${customLabel || '(cleared)'}`);
      json(res, 200, { ok: true, deviceId: id, customLabel });
      return;
    }

    if (req.method === 'DELETE') {
      if (cleanMode) {
        rejectCleanMode(res);
        return;
      }
      deletedProfiles[id] = Date.now();
      saveDeletedProfiles();
      try {
        fs.unlinkSync(profileFile(id));
      } catch {
        // 不存在也算删除成功
      }
      console.log(`[profile] ${new Date().toISOString()} deleted ${id}`);
      json(res, 200, { ok: true });
      return;
    }

    json(res, 405, { error: 'method not allowed' });
    return;
  }

  if (pathname === '/api/highlights' || pathname.startsWith('/api/highlights/')) {
    if (!authOk(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }

    if (pathname === '/api/highlights' && req.method === 'GET') {
      json(res, 200, { highlights: cleanMode ? [] : listHighlights() });
      return;
    }

    const key = decodeURIComponent(pathname.slice('/api/highlights/'.length) || '').trim();
    if (!/^[a-f0-9]{24}$/i.test(key)) {
      json(res, 400, { error: 'invalid key' });
      return;
    }

    if (req.method === 'GET') {
      if (cleanMode) {
        json(res, 404, { error: 'not found' });
        return;
      }
      const data = readHighlight(key);
      if (!data) {
        json(res, 404, { error: 'not found' });
        return;
      }
      json(res, 200, { ...data, revision: recordRevision(data) });
      return;
    }

    if (req.method === 'PUT') {
      if (cleanMode) {
        rejectCleanMode(res);
        return;
      }
      let payload;
      try {
        payload = JSON.parse(await readBody(req, 8 * 1024));
      } catch (error) {
        json(res, error.status || 400, { error: 'invalid json' });
        return;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        json(res, 400, { error: 'payload must be an object' });
        return;
      }
      const at = Number(payload.at);
      if (!Number.isFinite(at) || at < 0 || at > 7 * 86400) {
        json(res, 400, { error: 'invalid at' });
        return;
      }
      const baseCheck = parseBaseRevision(payload);
      if (!baseCheck.valid) {
        json(res, 400, { error: 'baseRevision 非法' });
        return;
      }
      const existing = readHighlight(key);
      const purged = existing ? null : ledgerSection('highlights')[key] || null;
      const authority = existing || purged;
      const currentRevision = authority ? recordRevision(authority) : 0;
      if (baseCheck.provided && baseCheck.value !== currentRevision) {
        revisionConflict(res, 'highlight', currentRevision, {
          key,
          record: authority ? { ...authority, revision: currentRevision } : null,
        });
        return;
      }
      const clientUpdatedAt =
        Number(payload.clientUpdatedAt) > 0 ? Number(payload.clientUpdatedAt) : Date.now();
      if (!baseCheck.provided && authority && Number(authority.clientUpdatedAt) > clientUpdatedAt) {
        json(res, 200, { ok: true, skipped: true, ...authority, revision: currentRevision });
        return;
      }
      const nextRevision = allocateRevisionOrReply(res);
      if (nextRevision === null) return;
      const record = {
        key,
        at: Math.round(at * 100) / 100,
        clientUpdatedAt,
        updatedAt: Date.now(),
        revision: nextRevision,
      };
      writeJsonAtomic(highlightFile(key), record);
      if (purged) {
        delete ledgerSection('highlights')[key];
        saveTombstoneLedger();
      }
      touchSynced();
      json(res, 200, { ok: true, ...record });
      return;
    }

    json(res, 405, { error: 'method not allowed' });
    return;
  }

  // 跨设备续播进度。key 与高光同口径：SHA256(作品编号) 前 24 位，服务端不可逆看不到番号。
  // position/duration 单位秒；position<=0 表示「从头播/已看完」的清除标记。新协议按修订号裁决，旧客户端兼容时间戳。
  if (pathname === '/api/progress' || pathname.startsWith('/api/progress/')) {
    if (!authOk(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }

    if (pathname === '/api/progress' && req.method === 'GET') {
      json(res, 200, { progress: cleanMode ? [] : listProgress() });
      return;
    }

    const key = decodeURIComponent(pathname.slice('/api/progress/'.length) || '').trim();
    if (!/^[a-f0-9]{24}$/i.test(key)) {
      json(res, 400, { error: 'invalid key' });
      return;
    }

    if (req.method === 'GET') {
      if (cleanMode) {
        json(res, 404, { error: 'not found' });
        return;
      }
      const data = readProgress(key);
      if (!data) {
        json(res, 404, { error: 'not found' });
        return;
      }
      json(res, 200, { ...data, revision: recordRevision(data) });
      return;
    }

    if (req.method === 'PUT') {
      if (cleanMode) {
        rejectCleanMode(res);
        return;
      }
      let payload;
      try {
        payload = JSON.parse(await readBody(req, 8 * 1024));
      } catch (error) {
        json(res, error.status || 400, { error: 'invalid json' });
        return;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        json(res, 400, { error: 'payload must be an object' });
        return;
      }
      const position = Number(payload.position);
      const duration = Number(payload.duration);
      if (!Number.isFinite(position) || position < 0 || position > 7 * 86400) {
        json(res, 400, { error: 'invalid position' });
        return;
      }
      if (!Number.isFinite(duration) || duration < 0 || duration > 7 * 86400) {
        json(res, 400, { error: 'invalid duration' });
        return;
      }
      const baseCheck = parseBaseRevision(payload);
      if (!baseCheck.valid) {
        json(res, 400, { error: 'baseRevision 非法' });
        return;
      }
      const existing = readProgress(key);
      const purged = existing ? null : ledgerSection('progress')[key] || null;
      const authority = existing || purged;
      const currentRevision = authority ? recordRevision(authority) : 0;
      if (baseCheck.provided && baseCheck.value !== currentRevision) {
        revisionConflict(res, 'progress', currentRevision, {
          key,
          record: authority ? { ...authority, revision: currentRevision } : null,
        });
        return;
      }
      const clientUpdatedAt =
        Number(payload.clientUpdatedAt) > 0 ? Number(payload.clientUpdatedAt) : Date.now();
      if (!baseCheck.provided && authority && Number(authority.clientUpdatedAt) > clientUpdatedAt) {
        json(res, 200, { ok: true, skipped: true, ...authority, revision: currentRevision });
        return;
      }
      const nextRevision = allocateRevisionOrReply(res);
      if (nextRevision === null) return;
      const record = {
        key,
        position: Math.round(position * 100) / 100,
        duration: Math.round(duration * 100) / 100,
        clientUpdatedAt,
        updatedAt: Date.now(),
        revision: nextRevision,
      };
      writeJsonAtomic(progressFile(key), record);
      if (purged) {
        delete ledgerSection('progress')[key];
        saveTombstoneLedger();
      }
      touchSynced();
      json(res, 200, { ok: true, ...record });
      return;
    }

    json(res, 405, { error: 'method not allowed' });
    return;
  }

  if (pathname === '/api/subtitles' || pathname.startsWith('/api/subtitles/')) {
    if (!authOk(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }

    // 列清单：客户端「点同步」时用它把服务端已有的字幕一次性带回来。
    // 干净模式下不暴露任何内容，返回空清单而不是 404，客户端就不用区分了。
    if (pathname === '/api/subtitles' && req.method === 'GET') {
      json(res, 200, { subtitles: cleanMode ? [] : listSubtitles() });
      return;
    }

    const key = decodeURIComponent(pathname.slice('/api/subtitles/'.length) || '').trim();
    if (!PROFILE_ID.test(key)) {
      json(res, 400, { error: 'invalid key' });
      return;
    }

    if (req.method === 'GET') {
      if (cleanMode) {
        json(res, 404, { error: 'not found' });
        return;
      }
      const data = readSubtitle(key);
      if (!data) {
        json(res, 404, { error: 'not found' });
        return;
      }
      // 墓碑可直接读取 deleted:true / deletedAt / clientUpdatedAt / revision，正文已清空
      json(res, 200, { ...data, revision: recordRevision(data) });
      return;
    }

    if (req.method === 'PUT') {
      if (cleanMode) {
        rejectCleanMode(res);
        return;
      }
      let payload;
      try {
        payload = JSON.parse(await readBody(req, 2 * 1024 * 1024));
      } catch (error) {
        json(res, error.status || 400, { error: 'invalid json' });
        return;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        json(res, 400, { error: 'payload must be an object' });
        return;
      }
      const name = typeof payload.name === 'string' ? payload.name.slice(0, 200) : '';
      const text = typeof payload.text === 'string' ? payload.text : '';
      const existing = readSubtitle(key);
      // 墓碑超过保留期被清理后仍留在账本里：拦截离线旧设备把已删除字幕重新传回来
      const purged = existing ? null : ledgerSection('subtitles')[key] || null;
      const authority = existing || purged;
      const currentRevision = authority ? recordRevision(authority) : 0;
      const baseCheck = parseBaseRevision(payload);
      if (!baseCheck.valid) {
        json(res, 400, { error: 'baseRevision 非法' });
        return;
      }
      if (baseCheck.provided && baseCheck.value !== currentRevision) {
        revisionConflict(res, 'subtitle', currentRevision, {
          key,
          record: authority || null,
          deleted: isSubtitleDeleted(authority),
          deletedAt: isSubtitleDeleted(authority) ? Number(authority.deletedAt) || 0 : 0,
          clientUpdatedAt: authority ? subtitleModifiedAt(authority) : 0,
          updatedAt: Number(authority?.updatedAt) || 0,
        });
        return;
      }
      const rawStamp = Number(payload.clientUpdatedAt);
      const hasStamp = Number.isFinite(rawStamp) && rawStamp > 0;
      const incomingStamp = hasStamp ? Math.trunc(rawStamp) : 0;

      if (!baseCheck.provided) {
        if (isSubtitleDeleted(authority)) {
          // 旧客户端兼容：恢复必须带明确且晚于删除版本的 clientUpdatedAt；
          // 旧设备不带版本或版本更旧的上传一律跳过，不能复活旧字幕。
          const tombstoneStamp = subtitleModifiedAt(authority);
          if (!hasStamp || incomingStamp <= tombstoneStamp) {
            json(res, 200, {
              ok: true,
              skipped: true,
              key,
              deleted: true,
              clientUpdatedAt: tombstoneStamp,
              deletedAt: Number(authority.deletedAt) || 0,
              revision: currentRevision,
              record: authority,
              updatedAt: Number(authority.updatedAt) || 0,
            });
            return;
          }
        }

        // 客户端带上「这份字幕在本机最后一次改动的时间」。多台设备都点同步时，
        // 用它裁决先后：晚改的赢，避免旧数据把新数据顶掉。
        const legacyStamp = hasStamp ? incomingStamp : Date.now();
        if (!isSubtitleDeleted(authority) && authority && Number(authority.clientUpdatedAt) > legacyStamp) {
          json(res, 200, {
            ok: true,
            skipped: true,
            key,
            deleted: false,
            clientUpdatedAt: Number(authority.clientUpdatedAt) || 0,
            revision: currentRevision,
            record: authority,
            updatedAt: authority.updatedAt,
          });
          return;
        }
      }
      const baseExisting = isSubtitleDeleted(authority) ? null : authority;
      let clientUpdatedAt = hasStamp ? incomingStamp : Date.now();
      if (baseCheck.provided && authority) {
        clientUpdatedAt = Math.max(clientUpdatedAt, subtitleModifiedAt(authority) + 1);
      }
      // text 传空表示「只更新样式，保留服务端已有的正文」
      const mergedText = (text || baseExisting?.text || '').slice(0, 2 * 1024 * 1024);
      const nextRevision = allocateRevisionOrReply(res);
      if (nextRevision === null) return;
      const saved = {
        key,
        name: name || baseExisting?.name || '',
        text: mergedText,
        // 没带 style 表示「这次只更正文」，别把已有的样式冲掉
        style: payload.style === undefined
          ? (baseExisting?.style || {})
          : cleanSubtitleStyle(payload.style),
        clientUpdatedAt,
        revision: nextRevision,
        updatedAt: Date.now(),
      };
      writeSubtitleRecord(key, saved);
      if (purged) {
        delete ledgerSection('subtitles')[key];
        saveTombstoneLedger();
      }
      console.log(`[subtitle] ${new Date().toISOString()} saved ${key} (${name || '(style only)'})`);
      json(res, 200, {
        ok: true,
        key,
        deleted: false,
        clientUpdatedAt: saved.clientUpdatedAt,
        revision: saved.revision,
        updatedAt: saved.updatedAt,
      });
      return;
    }

    if (req.method === 'DELETE') {
      if (cleanMode) {
        rejectCleanMode(res);
        return;
      }
      // 删除版本可从 query 或 JSON body 传入；旧客户端不传时用服务端接收时间
      let deletePayload = {};
      try {
        const rawBody = await readBody(req, 8 * 1024);
        if (rawBody.trim()) deletePayload = JSON.parse(rawBody);
      } catch (error) {
        json(res, error.status || 400, { error: 'invalid json' });
        return;
      }
      const queryStamp = Number(url.searchParams.get('clientUpdatedAt'));
      const bodyStamp = Number(deletePayload?.clientUpdatedAt);
      const rawStamp =
        Number.isFinite(queryStamp) && queryStamp > 0
          ? queryStamp
          : Number.isFinite(bodyStamp) && bodyStamp > 0
            ? bodyStamp
            : 0;
      const queryBaseRaw = url.searchParams.get('baseRevision');
      const bodyBaseRaw = deletePayload?.baseRevision;
      const baseCheck = parseBaseRevision(
        queryBaseRaw !== null
          ? { baseRevision: queryBaseRaw }
          : bodyBaseRaw !== undefined
            ? { baseRevision: bodyBaseRaw }
            : {},
      );
      if (!baseCheck.valid) {
        json(res, 400, { error: 'baseRevision 非法' });
        return;
      }
      const existing = readSubtitle(key);
      const purged = existing ? null : ledgerSection('subtitles')[key] || null;
      const authority = existing || purged;
      const existingStamp = subtitleModifiedAt(authority);
      const currentRevision = authority ? recordRevision(authority) : 0;
      if (baseCheck.provided && baseCheck.value !== currentRevision) {
        revisionConflict(res, 'subtitle', currentRevision, {
          key,
          record: authority || null,
          deleted: isSubtitleDeleted(authority),
          deletedAt: isSubtitleDeleted(authority) ? Number(authority.deletedAt) || 0 : 0,
          clientUpdatedAt: existingStamp,
          updatedAt: Number(authority?.updatedAt) || 0,
        });
        return;
      }
      let stamp = rawStamp > 0 ? Math.trunc(rawStamp) : Date.now();
      if (baseCheck.provided && authority) stamp = Math.max(stamp, existingStamp + 1);

      if (!baseCheck.provided) {
        if (authority && existingStamp > stamp) {
          // 存在更新的修改/恢复记录：这次旧删除不生效，返回当前权威状态
          json(res, 200, {
            ok: true,
            skipped: true,
            key,
            deleted: isSubtitleDeleted(authority),
            clientUpdatedAt: existingStamp,
            deletedAt: isSubtitleDeleted(authority) ? Number(authority.deletedAt) || 0 : 0,
            revision: currentRevision,
            record: authority,
            updatedAt: Number(authority.updatedAt) || 0,
          });
          return;
        }
        if (isSubtitleDeleted(authority) && existingStamp === stamp) {
          json(res, 200, {
            ok: true,
            skipped: true,
            key,
            deleted: true,
            clientUpdatedAt: existingStamp,
            deletedAt: Number(authority.deletedAt) || 0,
            revision: currentRevision,
            record: authority,
            updatedAt: Number(authority.updatedAt) || 0,
          });
          return;
        }
      }
      const now = Date.now();
      const nextRevision = allocateRevisionOrReply(res);
      if (nextRevision === null) return;
      const tombstone = {
        key,
        deleted: true,
        deletedAt: now,
        clientUpdatedAt: stamp,
        revision: nextRevision,
        updatedAt: now,
      };
      writeSubtitleRecord(key, tombstone);
      if (purged) {
        delete ledgerSection('subtitles')[key];
        saveTombstoneLedger();
      }
      console.log(`[subtitle] ${new Date().toISOString()} deleted tombstone ${key} v=${stamp}`);
      json(res, 200, {
        ok: true,
        key,
        deleted: true,
        clientUpdatedAt: stamp,
        deletedAt: tombstone.deletedAt,
        revision: tombstone.revision,
        updatedAt: tombstone.updatedAt,
      });
      return;
    }

    json(res, 405, { error: 'method not allowed' });
    return;
  }

  if (pathname === '/api/storage') {
    if (!authOk(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    if (req.method === 'GET') {
      json(res, 200, {
        dataDir: DATA_DIR,
        profilesDir,
        defaultProfilesDir: DEFAULT_PROFILES_DIR,
        deviceCount: listProfiles().length,
      });
      return;
    }
    if (req.method === 'PUT') {
      let payload;
      try {
        payload = JSON.parse(await readBody(req, 8 * 1024));
      } catch (error) {
        json(res, error.status || 400, { error: 'invalid json' });
        return;
      }
      try {
        const target = assertSafeDir(payload?.profilesDir);
        const source = path.resolve(profilesDir);
        const names = migrateProfiles(target);
        // 先落配置再删源：配置写失败时原目录完整，服务继续用旧目录
        writeJsonAtomic(STORAGE_FILE, { profilesDir: target });
        profilesDir = target;
        for (const name of names) {
          try {
            fs.unlinkSync(path.join(source, name));
          } catch {
            // 删不掉不影响使用，留着当备份
          }
        }
        console.log(`[storage] ${new Date().toISOString()} profiles -> ${target} (moved ${names.length})`);
        json(res, 200, { ok: true, profilesDir: target, moved: names.length });
      } catch (error) {
        json(res, error.status || 500, { error: error.message || 'migration failed' });
      }
      return;
    }
    json(res, 405, { error: 'method not allowed' });
    return;
  }

  if (pathname === '/api/tombstones/cleanup') {
    if (!authOk(req)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }
    if (cleanMode) {
      rejectCleanMode(res);
      return;
    }
    const result = runTombstoneGc();
    json(res, 200, { ok: true, ...result });
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(pathname, res);
    return;
  }

  json(res, 405, { error: 'method not allowed' });
}

// 单个请求出错只回 500，不让一个异常把整个服务带崩（Node 22 未处理拒绝会直接退进程）
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    console.error(`[http] ${req.method} ${req.url} failed:`, error);
    if (res.headersSent || res.destroyed) {
      if (!res.writableEnded) res.destroy();
      return;
    }
    const status = error.status || (error instanceof URIError ? 400 : 500);
    json(res, status, { error: error.message || 'internal error' });
  });
});

process.on('unhandledRejection', (reason) => {
  console.error('[fatal] unhandled rejection:', reason);
});
process.on('uncaughtException', (error) => {
  console.error('[fatal] uncaught exception:', error);
});

server.listen(PORT, HOST, () => {
  console.log(`[favour-sync] http://${HOST}:${PORT}`);
  console.log(`[favour-sync] data: ${DATA_DIR}`);
  console.log(`[favour-sync] profiles: ${profilesDir}`);
  console.log(`[favour-sync] token: ${token.slice(0, 4)}… (完整令牌见 ${TOKEN_FILE})`);
  console.log(`[favour-sync] items: ${snapshot.items.length}, updated: ${snapshot.updatedAt || 'never'}`);
  console.log(`[favour-sync] tombstones: ttl=${TOMBSTONE_TTL_DAYS}d ledgerTtl=${TOMBSTONE_LEDGER_TTL_DAYS}d`);
  if (TOMBSTONE_TTL_MS > 0) {
    autoRunTombstoneGc();
    const gcTimer = setInterval(autoRunTombstoneGc, TOMBSTONE_GC_INTERVAL_MS);
    if (typeof gcTimer.unref === 'function') gcTimer.unref();
  }
});
