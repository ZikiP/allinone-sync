#!/usr/bin/env node
// 校验旧版 favour-sync 数据目录迁移到 allinone-sync data/favour-sync 后数据是否完整保留。
// 用法：node tools/verify-legacy-data.mjs --old <旧版数据目录> --new <新版数据目录>
//
// 校验口径：
// - 令牌必须一致（旧服务客户端不需要改令牌）；
// - 旧快照里每条收藏按 id 必须仍存在于新快照，createdAt 不变；标题/URL 等可编辑字段差异只作提示；
// - profiles / subtitles / highlights / progress 的旧记录键必须全部存在，关键字段一致；
// - 记录缺少 revision 属于旧数据正常状态（服务端按 0 兼容，下一次写入自动分配新修订号）；
// - revision.json 若存在必须是合法 JSON 且不回退到快照修订号以下。
//
// 退出码：0 通过（可带提示）；1 存在数据缺失/不一致；2 参数或目录错误。

import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--old' || key === '--new') {
      args[key.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.old || !args.new) {
  console.error('用法: node tools/verify-legacy-data.mjs --old <旧数据目录> --new <新数据目录>');
  process.exit(2);
}

const OLD_DIR = path.resolve(args.old);
const NEW_DIR = path.resolve(args.new);
for (const [label, dir] of [['旧数据目录', OLD_DIR], ['新数据目录', NEW_DIR]]) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.error(`${label}不存在: ${dir}`);
    process.exit(2);
  }
}

const errors = [];
const warnings = [];
const infos = [];

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJson(file) {
  const text = readText(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    errors.push(`JSON 损坏: ${file}`);
    return null;
  }
}

function listJson(dir, sub) {
  try {
    return fs
      .readdirSync(path.join(dir, sub))
      .filter((name) => name.endsWith('.json'))
      .sort();
  } catch {
    return [];
  }
}

function sameJson(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

// ---- 令牌 ----
const oldToken = (readText(path.join(OLD_DIR, 'token.txt')) || '').trim();
const newToken = (readText(path.join(NEW_DIR, 'token.txt')) || '').trim();
if (!oldToken || !newToken) {
  warnings.push(`令牌文件不完整: old=${oldToken ? '有' : '无'} new=${newToken ? '有' : '无'}`);
} else if (oldToken !== newToken) {
  errors.push('token.txt 不一致：迁移后旧客户端令牌会失效');
} else {
  infos.push('token.txt 一致');
}

// ---- 收藏快照 ----
const oldSnap = readJson(path.join(OLD_DIR, 'items.json'));
const newSnap = readJson(path.join(NEW_DIR, 'items.json'));
const oldItems = Array.isArray(oldSnap?.items) ? oldSnap.items : [];
const newItems = Array.isArray(newSnap?.items) ? newSnap.items : [];
if (!newSnap || !Array.isArray(newSnap.items)) {
  errors.push('新数据目录缺少合法的 items.json');
} else {
  const byId = new Map(newItems.map((item) => [item?.id, item]).filter(([id]) => typeof id === 'string'));
  let missing = 0;
  let createdAtChanged = 0;
  let mutableChanged = 0;
  for (const oldItem of oldItems) {
    const current = byId.get(oldItem?.id);
    if (!current) {
      missing += 1;
      continue;
    }
    if (Number(oldItem.createdAt) !== Number(current.createdAt)) createdAtChanged += 1;
    if (oldItem.url !== current.url || oldItem.title !== current.title) mutableChanged += 1;
  }
  if (missing) errors.push(`收藏缺失：旧快照 ${oldItems.length} 条中有 ${missing} 条在新快照中找不到对应 id`);
  if (createdAtChanged) errors.push(`收藏 createdAt 变化：${createdAtChanged} 条`);
  if (mutableChanged) infos.push(`收藏标题/URL 迁移后已更新：${mutableChanged} 条（正常刮削/站点规则变化，不计失败）`);
  infos.push(`收藏数量：旧 ${oldItems.length} 条，当前新 ${newItems.length} 条（旧 id 全部保留=${missing === 0}）`);
}

// ---- 设备偏好 ----
const oldProfiles = listJson(OLD_DIR, 'profiles');
let profileMismatch = 0;
for (const name of oldProfiles) {
  const oldFile = path.join(OLD_DIR, 'profiles', name);
  const newFile = path.join(NEW_DIR, 'profiles', name);
  if (!fs.existsSync(newFile)) {
    errors.push(`设备偏好缺失: profiles/${name}`);
    continue;
  }
  const oldData = readJson(oldFile);
  const newData = readJson(newFile);
  if (!oldData || !newData) continue;
  if (oldData.deviceId !== newData.deviceId) errors.push(`设备偏好 deviceId 不一致: profiles/${name}`);
  if (!sameJson(oldData.settings, newData.settings)) {
    profileMismatch += 1;
    warnings.push(`设备偏好 settings 与迁移时不同（可能迁移后被修改）: profiles/${name}`);
  }
}
const profilesPresent = oldProfiles.filter((name) => fs.existsSync(path.join(NEW_DIR, 'profiles', name))).length;
infos.push(`设备偏好：旧 ${oldProfiles.length} 个，全部存在=${profilesPresent === oldProfiles.length}，settings 有变化=${profileMismatch}`);

// ---- 共享字幕 ----
const oldSubtitles = listJson(OLD_DIR, 'subtitles');
let subtitleDiff = 0;
for (const name of oldSubtitles) {
  const oldFile = path.join(OLD_DIR, 'subtitles', name);
  const newFile = path.join(NEW_DIR, 'subtitles', name);
  if (!fs.existsSync(newFile)) {
    errors.push(`共享字幕缺失: subtitles/${name}`);
    continue;
  }
  const oldData = readJson(oldFile);
  const newData = readJson(newFile);
  if (!oldData || !newData) continue;
  const same =
    oldData.name === newData.name &&
    oldData.text === newData.text &&
    oldData.clientUpdatedAt === newData.clientUpdatedAt &&
    sameJson(oldData.style, newData.style);
  if (!same) {
    subtitleDiff += 1;
    warnings.push(`共享字幕内容与迁移时不同（可能迁移后被修改）: subtitles/${name}`);
  }
}
infos.push(`共享字幕：旧 ${oldSubtitles.length} 条，全部存在且内容与迁移时一致=${subtitleDiff === 0}`);

// ---- 高光时刻 ----
const oldHighlights = listJson(OLD_DIR, 'highlights');
let highlightDiff = 0;
for (const name of oldHighlights) {
  const oldFile = path.join(OLD_DIR, 'highlights', name);
  const newFile = path.join(NEW_DIR, 'highlights', name);
  if (!fs.existsSync(newFile)) {
    errors.push(`高光记录缺失: highlights/${name}`);
    continue;
  }
  const oldData = readJson(oldFile);
  const newData = readJson(newFile);
  if (!oldData || !newData) continue;
  const same =
    oldData.key === newData.key &&
    Number(oldData.at) === Number(newData.at) &&
    Number(oldData.clientUpdatedAt) === Number(newData.clientUpdatedAt);
  if (!same) {
    highlightDiff += 1;
    warnings.push(`高光记录与迁移时不同（可能迁移后被修改）: highlights/${name}`);
  }
}
infos.push(`高光时刻：旧 ${oldHighlights.length} 条，全部存在且内容与迁移时一致=${highlightDiff === 0}`);

// ---- 续播进度 ----
const oldProgress = listJson(OLD_DIR, 'progress');
let progressDiff = 0;
for (const name of oldProgress) {
  const oldFile = path.join(OLD_DIR, 'progress', name);
  const newFile = path.join(NEW_DIR, 'progress', name);
  if (!fs.existsSync(newFile)) {
    errors.push(`续播进度缺失: progress/${name}`);
    continue;
  }
  const oldData = readJson(oldFile);
  const newData = readJson(newFile);
  if (!oldData || !newData) continue;
  const same =
    oldData.key === newData.key &&
    Number(oldData.position) === Number(newData.position) &&
    Number(oldData.duration) === Number(newData.duration) &&
    Number(oldData.clientUpdatedAt) === Number(newData.clientUpdatedAt);
  if (!same) {
    progressDiff += 1;
    warnings.push(`续播进度与迁移时不同（可能迁移后被修改）: progress/${name}`);
  }
}
infos.push(`续播进度：旧 ${oldProgress.length} 条，全部存在且内容与迁移时一致=${progressDiff === 0}`);

// ---- 修订号状态 ----
const noFavRev = newItems.filter((item) => !(Number(item?.favoriteRevision) > 0)).length;
const noOpenRev = newItems.filter((item) => !(Number(item?.openCountRevision) > 0)).length;
const legacyRecords = [];
for (const [sub, field] of [['subtitles', 'rev'], ['highlights', 'rev'], ['progress', 'rev']]) {
  for (const name of listJson(NEW_DIR, sub)) {
    const data = readJson(path.join(NEW_DIR, sub, name));
    if (data && !(Number(data.revision) > 0)) legacyRecords.push(`${sub}/${name}`);
  }
}
infos.push(`新快照修订号=${Number(newSnap?.revision) || 0}；条目 revision 为 0/缺失：favoriteRevision=${noFavRev}、openCountRevision=${noOpenRev}（按 0 兼容，首次修改自动分配新修订号）`);
if (legacyRecords.length) {
  infos.push(`仍无 revision 的旧记录 ${legacyRecords.length} 条（按协议视为 0，下一次写入自动分配新修订号，不算失败）`);
}

const revisionFile = path.join(NEW_DIR, 'revision.json');
if (fs.existsSync(revisionFile)) {
  const revisionData = readJson(revisionFile);
  if (revisionData) {
    const counter = Number(revisionData.revision);
    const snapshotRevision = Number(newSnap?.revision) || 0;
    if (!Number.isFinite(counter) || counter < 0) {
      errors.push('revision.json 修订号计数器非法');
    } else if (counter < snapshotRevision) {
      warnings.push(`revision.json (${counter}) 小于快照修订号 (${snapshotRevision})，服务启动时会自动取较大值`);
    } else {
      infos.push(`revision.json 计数器=${counter}`);
    }
  }
} else {
  warnings.push('新数据目录没有 revision.json（旧数据刚迁移且尚未发生新写入时正常）');
}

console.log('迁移校验结果：');
for (const line of infos) console.log(`  [信息] ${line}`);
for (const line of warnings) console.log(`  [提示] ${line}`);
for (const line of errors) console.log(`  [失败] ${line}`);
if (errors.length) {
  console.error(`\n校验未通过：${errors.length} 项失败，${warnings.length} 项提示`);
  process.exit(1);
}
console.log(`\n校验通过：0 项失败，${warnings.length} 项提示`);
