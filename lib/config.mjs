import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = process.env.ALLINONE_ROOT
  ? path.resolve(process.env.ALLINONE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = '1.0.0';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeObjects(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (isPlainObject(value) && isPlainObject(base?.[key])) {
      out[key] = mergeObjects(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function mergeServices(baseList, overrideList) {
  const out = (baseList || []).map((svc) => ({ ...svc }));
  for (const entry of overrideList || []) {
    const index = out.findIndex((svc) => svc.id === entry.id);
    if (index >= 0) out[index] = mergeObjects(out[index], entry);
    else out.push({ ...entry });
  }
  return out;
}

function expand(value) {
  if (typeof value === 'string') return value.replaceAll('${ROOT}', ROOT);
  return value;
}

function expandEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env || {})) {
    out[key] = expand(String(value));
  }
  return out;
}

/**
 * 读取 services.json，并叠加可选的 services.local.json（本机覆盖，不入库）。
 * 返回的所有路径都已解析成绝对路径。
 */
export function loadConfig({ configFile, localFile } = {}) {
  const baseFile = configFile || process.env.ALLINONE_CONFIG || path.join(ROOT, 'services.json');
  const base = readJson(baseFile);
  const localPath = localFile || process.env.ALLINONE_LOCAL_CONFIG || path.join(ROOT, 'services.local.json');

  let merged = base;
  if (fs.existsSync(localPath)) {
    const local = readJson(localPath);
    merged = mergeObjects(base, local);
    merged.services = mergeServices(base.services, local.services);
  }

  const platformRaw = merged.platform || {};
  const platform = {
    id: platformRaw.id || 'allinone-sync',
    name: platformRaw.name || 'AllInOne Sync',
    description: platformRaw.description || '多设备同步服务整合平台',
    port: Number(platformRaw.port || 8790),
    host: platformRaw.host || '127.0.0.1',
    basePath: String(platformRaw.basePath || '').replace(/\/+$/, ''),
    tokenFile: path.resolve(ROOT, expand(platformRaw.tokenFile || 'data/token.txt')),
    logFile: path.resolve(ROOT, expand(platformRaw.logFile || 'logs/allinone-sync.log')),
    logMaxBytes: Number(platformRaw.logMaxBytes || 5 * 1024 * 1024),
    logKeep: Number(platformRaw.logKeep || 5),
    healthIntervalMs: Number(platformRaw.healthIntervalMs || 5000),
    autoStart: platformRaw.autoStart !== false,
    autoRestart: platformRaw.autoRestart !== false,
    dataDir: path.resolve(ROOT, expand(platformRaw.dataDir || 'data')),
  };

  const services = (merged.services || []).map((svc) => {
    const id = String(svc.id || '').trim();
    if (!id) throw new Error('services.json 中存在缺少 id 的服务');
    const dir = path.resolve(ROOT, expand(svc.dir || `services/${id}`));
    const entry = path.resolve(dir, expand(svc.entry || 'server.mjs'));
    const host = svc.host || '127.0.0.1';
    const port = Number(svc.port);
    if (!Number.isFinite(port) || port <= 0) throw new Error(`服务 ${id} 的 port 非法`);
    const healthPath = svc.healthPath || '/api/health';
    const healthUrl = svc.healthUrl || `http://127.0.0.1:${port}${healthPath}`;
    return {
      id,
      name: svc.name || id,
      description: svc.description || '',
      kind: svc.kind || 'generic',
      dir,
      entry,
      host,
      port,
      healthPath,
      healthUrl,
      url: svc.url || '',
      logFile: path.resolve(ROOT, expand(svc.logFile || `logs/${id}.log`)),
      env: expandEnv(svc.env),
      autoRestart: svc.autoRestart !== false,
      maxRestarts: Number(svc.maxRestarts || 10),
      startTimeoutMs: Number(svc.startTimeoutMs || 8000),
      stopTimeoutMs: Number(svc.stopTimeoutMs || 5000),
      meta: svc.meta || {},
    };
  });

  const ids = new Set();
  for (const svc of services) {
    if (ids.has(svc.id)) throw new Error(`services.json 中服务 id 重复：${svc.id}`);
    ids.add(svc.id);
  }

  const backupRaw = merged.backup || {};
  const backup = {
    dir: path.resolve(ROOT, expand(backupRaw.dir || 'backups')),
    oneDriveDir: backupRaw.oneDriveDir ? path.resolve(ROOT, expand(backupRaw.oneDriveDir)) : '',
    keepLocal: Math.max(1, Number(backupRaw.keepLocal) || 14),
    keepDaily: Math.max(1, Number(backupRaw.keepDaily) || 14),
    keepWeekly: Math.max(1, Number(backupRaw.keepWeekly) || 8),
    keepMonthly: Math.max(1, Number(backupRaw.keepMonthly) || 6),
    includeTokens: backupRaw.includeTokens === true,
    includeLogs: backupRaw.includeLogs === true,
    stateFile: path.resolve(ROOT, expand(backupRaw.stateFile || 'data/backup-state.json')),
    logFile: path.resolve(ROOT, expand(backupRaw.logFile || 'logs/backup.log')),
    scheduleTime: String(backupRaw.scheduleTime || '03:30'),
  };

  return {
    platform,
    services,
    backup,
    configFile: baseFile,
    localFile: fs.existsSync(localPath) ? localPath : null,
  };
}
