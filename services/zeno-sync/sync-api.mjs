import { hostname } from 'node:os';
import { listClients, pull, saveClientState, stats } from './db.mjs';
import { pushAll } from './merge.mjs';
import { removePlugin } from './deletes.mjs';
import { allowedHosts, refreshAllowed } from './allowlist.mjs';
import { json, readBody } from './respond.mjs';
import { metricsSnapshot } from './metrics.mjs';

/**
 * 同步与状态 API
 *
 * 从 Zeno 的 server/sync-api.mjs 抽出：只保留多端数据收敛相关的端点，
 * 不包含阅读器静态资源、抓取代理与渲染逻辑，可作为独立同步服务运行。
 *
 * @returns {Promise<boolean>} 已经处理完了（true 时调用方不要再往下走）
 */
export async function handleSyncApi(req, res, url, auth) {
  const path = url.pathname;

  if (path === '/api/health') {
    const body = { ok: true, version: 1, ...stats(), allowedHostsCount: allowedHosts().size };
    if (auth(req)) {
      body.allowedHosts = [...allowedHosts()];
    } else {
      delete body.dbPath;
    }
    json(res, 200, body);
    return true;
  }

  if (path === '/api/metrics') {
    if (!auth(req)) {
      json(res, 401, { error: 'unauthorized' });
      return true;
    }
    json(res, 200, metricsSnapshot());
    return true;
  }

  if (path === '/api/sync/clients') {
    if (!auth(req)) {
      json(res, 401, { error: 'unauthorized' });
      return true;
    }
    json(res, 200, { clients: listClients() });
    return true;
  }

  if (path === '/api/sync/pull' && req.method === 'GET') {
    if (!auth(req)) {
      json(res, 401, { error: 'unauthorized' });
      return true;
    }
    const since = Number(url.searchParams.get('since') ?? 0);
    const deviceId = url.searchParams.get('deviceId') ?? 'unknown';
    const data = pull(Number.isFinite(since) ? since : 0);
    saveClientState(deviceId, data.seq, ua(req), clientLabel(req), clientRole(req));
    console.log(
      `[zeno-sync] pull device=${deviceId} since=${since} seq=${data.seq} unchanged=${Boolean(data.unchanged)}`,
    );
    json(res, 200, { ...data, serverTime: Date.now() });
    return true;
  }

  if (path === '/api/sync/push' && req.method === 'POST') {
    if (!auth(req)) {
      json(res, 401, { error: 'unauthorized' });
      return true;
    }
    const body = await readBody(req);
    validateSyncBody(body);
    const deviceId = body.deviceId ?? req.headers['x-device-id'] ?? 'unknown';
    dropFutureRows(body);
    const result = pushAll(body, deviceId);
    saveClientState(deviceId, body.seq ?? 0, ua(req), clientLabel(req), clientRole(req));
    refreshAllowed();
    const serverSeq = stats().seq;
    console.log(
      `[zeno-sync] push device=${deviceId} seq=${body.seq ?? 0} serverSeq=${serverSeq} applied=${JSON.stringify(result)}`,
    );
    json(res, 200, {
      ok: true,
      applied: result,
      serverSeq,
      serverTime: Date.now(),
      allowedHosts: [...allowedHosts()],
    });
    return true;
  }

  if (path === '/api/sync/forget-plugin' && req.method === 'POST') {
    if (!auth(req)) {
      json(res, 401, { error: 'unauthorized' });
      return true;
    }
    const body = await readBody(req);
    const id = String(body.id ?? '');
    if (!id) {
      json(res, 400, { error: 'missing id' });
      return true;
    }
    const removed = removePlugin(id, body.deviceId ?? 'unknown');
    refreshAllowed();
    console.log(`[zeno-sync] forget-plugin id=${id} device=${body.deviceId ?? 'unknown'} removed=${removed}`);
    json(res, 200, { ok: true, removed, allowedHosts: [...allowedHosts()] });
    return true;
  }

  return false;
}

/** 客户端时钟比服务端快出这么多，就认为它坏了 */
const FUTURE_SKEW_MS = 10 * 60_000;
/** 同步推送里所有带 updatedAt / deletedAt 的数组 */
const SYNC_ROWS = [
  'plugins',
  'shelf',
  'positions',
  'lastChapter',
  'bookmarks',
  'bookPrefs',
  'settings',
  'deletes',
];

const MAX_SYNC_ROWS = 20_000;
const MAX_SETTING_BYTES = 256 * 1024;
const MAX_PLUGIN_BYTES = 2 * 1024 * 1024;
const MAX_BOOK_PREFS_BYTES = 512 * 1024;

function bad(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

function validateSyncBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('同步体必须是对象');
  if (body.deviceId !== undefined && (typeof body.deviceId !== 'string' || body.deviceId.length > 100)) {
    bad('deviceId 非法');
  }

  for (const key of SYNC_ROWS) {
    const rows = body[key];
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) bad(`${key} 必须是数组`);
    if (rows.length > MAX_SYNC_ROWS) bad(`${key} 行数过多`);
    for (const r of rows) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) bad(`${key} 的行必须是对象`);
    }
  }

  for (const r of body.settings ?? []) {
    if (typeof r.key !== 'string' || !r.key || r.key.length > 256) bad('settings.key 非法');
    if (typeof r.value !== 'string' || r.value.length > MAX_SETTING_BYTES) bad('settings.value 非法');
  }

  for (const r of body.plugins ?? []) {
    if (typeof r.id !== 'string' || !r.id || r.id.length > 100) bad('plugins.id 非法');
    if (typeof r.data !== 'string' || !r.data || r.data.length > MAX_PLUGIN_BYTES) bad('plugins.data 非法');
    let plugin;
    try {
      plugin = JSON.parse(r.data);
    } catch {
      bad(`插件 ${r.id} 的 data 不是 JSON`);
    }
    if (!plugin || typeof plugin !== 'object' || plugin.meta?.id !== r.id) {
      bad(`插件 ${r.id} 的 meta.id 与 id 不一致`);
    }
  }

  for (const r of body.bookPrefs ?? []) {
    if (typeof r.data !== 'string' || r.data.length > MAX_BOOK_PREFS_BYTES) bad('bookPrefs.data 非法');
    try {
      JSON.parse(r.data);
    } catch {
      bad('bookPrefs.data 不是 JSON');
    }
  }

  const need = (key, fields) => {
    for (const r of body[key] ?? []) {
      for (const f of fields) {
        if (typeof r[f] !== 'string' || !r[f]) bad(`${key}.${f} 非法`);
      }
    }
  };
  need('shelf', ['pluginId', 'slug']);
  need('positions', ['pluginId', 'slug', 'chapterId']);
  need('lastChapter', ['pluginId', 'slug', 'chapterId']);
  need('bookPrefs', ['pluginId', 'slug']);
  need('bookmarks', ['key', 'pluginId', 'slug', 'chapterId']);
  need('deletes', ['kind', 'id']);
}

function dropFutureRows(body) {
  const horizon = Date.now() + FUTURE_SKEW_MS;
  const dropped = [];
  for (const key of SYNC_ROWS) {
    const rows = body[key];
    if (!Array.isArray(rows)) continue;
    body[key] = rows.filter((row) => {
      const ts = Number(row?.updatedAt ?? row?.deletedAt ?? 0);
      if (!Number.isFinite(ts) || ts <= horizon) return true;
      dropped.push(`${key}:${row?.key ?? row?.id ?? row?.chapterId ?? '?'}`);
      return false;
    });
  }
  if (dropped.length) {
    console.warn(
      `[zeno-sync] 丢弃 ${dropped.length} 条未来时间戳的同步行：${dropped.slice(0, 5).join(', ')}`,
    );
  }
}

function ua(req) {
  return req.headers['user-agent']?.slice(0, 200) ?? null;
}

function clientRole(req) {
  const peer = req.socket.remoteAddress ?? '';
  if (peer === '127.0.0.1' || peer === '::1' || peer.startsWith('::ffff:127.')) return 'server';
  const host = String(req.headers['x-client-host'] ?? '').toLowerCase().trim();
  const self = (hostname() || '').toLowerCase();
  if (host && self && (host === self || host.startsWith(`${self}.`))) return 'server';
  return 'client';
}

function clientLabel(req) {
  const raw = req.headers['x-device-label'];
  if (!raw) return null;
  try {
    return decodeURIComponent(String(raw)).slice(0, 60) || null;
  } catch {
    return null;
  }
}
