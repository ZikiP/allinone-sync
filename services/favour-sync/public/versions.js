// 编号版本解析 —— 与 favour-plugin/shared/versions.js 保持一致，改规则请两边一起改。
//
// 同一条目的不同版本在编号上体现为「基础编号 + 版本后缀」：
//   JUL-546                     原版
//   JUL-546-CHINESE-SUBTITLE    中文字幕
//   JUL-546-UNCENSORED-LEAK     无码流出
// 后缀从末尾往前剥离，只有全部命中字典才算版本；剥不动的（如 HMN-009-2 的「-2」）
// 视为完整编号，也就是另一条作品。播放优先级：中文字幕 > 无码 > 原版 > 其他。

const CODE_PATTERN = /^([A-Z][A-Z0-9]{1,9})-(\d{2,5})((?:-[A-Z0-9]+)*)$/;
const URL_SLUG_PATTERN = /^[a-z]{2,10}-\d{2,5}(?:-[a-z0-9]+)*$/;

const CN_SUB = new Set([
  'C', 'CH', 'CN', 'CHS', 'ZH', 'CHI', 'CHINESE', 'CHINESESUB', 'CHINESESUBTITLE',
  'CNSUB', 'CHSUB', 'SUBTITLE', 'SUB', '中字',
]);
const UNCENSORED = new Set([
  'U', 'UC', 'UNC', 'UNCENSORED', 'LEAK', 'DECENSOR', 'DECENSORED', 'REDUCED', 'MOSAIC', '无码',
]);
const QUALITY = new Set([
  '4K', '8K', 'FHD', 'HD', 'FULL', 'VR', 'AI', '60FPS', 'FPS', 'UPSCALE', 'ENHANCED',
  'REMASTER', 'REMASTERED',
]);

export const RANK_CN_SUB = 0;
export const RANK_UNCENSORED = 1;
export const RANK_PLAIN = 2;
export const RANK_OTHER = 3;

const PLAIN = Object.freeze({
  code: '',
  base: '',
  suffix: '',
  versioned: false,
  cnSub: false,
  uncensored: false,
  quality: [],
  label: '原版',
  rank: RANK_PLAIN,
});

function summarize(tokens) {
  let cnSub = false;
  let uncensored = false;
  const quality = [];

  for (const token of tokens) {
    if (CN_SUB.has(token)) cnSub = true;
    else if (UNCENSORED.has(token)) uncensored = true;
    else if (QUALITY.has(token)) quality.push(token);
    else return null;
  }

  const labels = [];
  if (cnSub) labels.push('中文字幕');
  if (uncensored) labels.push('无码');
  labels.push(...quality);

  return {
    cnSub,
    uncensored,
    quality,
    label: labels.join('·'),
    rank: cnSub ? RANK_CN_SUB : uncensored ? RANK_UNCENSORED : RANK_OTHER,
  };
}

function isVersionToken(token) {
  return CN_SUB.has(token) || UNCENSORED.has(token) || QUALITY.has(token);
}

export function parseCode(raw) {
  const code = String(raw == null ? '' : raw).replace(/\s+/g, '').toUpperCase();
  if (!code) return { ...PLAIN };

  const match = CODE_PATTERN.exec(code);
  if (match) {
    const tokens = match[3] ? match[3].slice(1).split('-').filter(Boolean) : [];
    let cut = tokens.length;
    while (cut > 0 && isVersionToken(tokens[cut - 1])) cut -= 1;

    if (cut < tokens.length) {
      const versionTokens = tokens.slice(cut);
      const info = summarize(versionTokens);
      if (info) {
        return {
          code,
          base: [match[1], match[2], ...tokens.slice(0, cut)].join('-'),
          suffix: '-' + versionTokens.join('-'),
          versioned: true,
          ...info,
        };
      }
    }
  }

  return { ...PLAIN, code, base: code };
}

export function slugOfUrl(url) {
  let pathname;
  try {
    pathname = new URL(String(url == null ? '' : url)).pathname;
  } catch {
    return '';
  }
  const segments = pathname.split('/').filter(Boolean);
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    let segment = segments[index];
    try {
      segment = decodeURIComponent(segment);
    } catch {
      // 保持原样
    }
    segment = segment.toLowerCase();
    if (URL_SLUG_PATTERN.test(segment)) return segment;
  }
  return '';
}

export function codeOfItem(item) {
  const extras = item && item.extras;
  if (Array.isArray(extras)) {
    const found = extras.find(
      (entry) => entry && entry.key === 'code' && typeof entry.value === 'string' && entry.value.trim(),
    );
    if (found) return found.value.trim();
  }
  return slugOfUrl(item && item.url);
}

export function versionOf(item) {
  return parseCode(codeOfItem(item));
}

export function workKeyOf(item) {
  return parseCode(codeOfItem(item)).base;
}

export function pickPreferred(items) {
  const list = Array.isArray(items) ? items : [];
  let best = null;
  let bestInfo = null;
  for (const item of list) {
    const info = versionOf(item);
    if (!best) {
      best = item;
      bestInfo = info;
      continue;
    }
    if (info.rank < bestInfo.rank) {
      best = item;
      bestInfo = info;
      continue;
    }
    if (info.rank === bestInfo.rank && (Number(item.updatedAt) || 0) > (Number(best.updatedAt) || 0)) {
      best = item;
      bestInfo = info;
    }
  }
  return best;
}

export function compareVersions(a, b) {
  const left = versionOf(a);
  const right = versionOf(b);
  if (left.rank !== right.rank) return left.rank - right.rank;
  return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
}

// 按作品分组，输出顺序沿用传入条目的顺序（调用方负责排序）
export function groupItems(items) {
  const map = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const key = workKeyOf(item) || `item:${item.id}`;
    let group = map.get(key);
    if (!group) {
      group = { key, items: [] };
      map.set(key, group);
    }
    group.items.push(item);
  }

  return [...map.values()].map(({ key, items: members }) => {
    const versions = members.slice().sort(compareVersions);
    const primary = pickPreferred(versions) || versions[0];
    const coverFrom = versions.find((entry) => entry.cover) || primary;
    const titleFrom = versions.find((entry) => entry.title) || primary;
    return {
      key,
      code: versionOf(primary).base,
      versions,
      primary,
      title: titleFrom.title || '',
      cover: coverFrom.cover || '',
      favorite: versions.some((entry) => entry.favorite),
      createdAt: Math.min(...versions.map((entry) => Number(entry.createdAt) || 0)),
      lastOpenedAt: Math.max(...versions.map((entry) => Number(entry.lastOpenedAt) || 0)),
    };
  });
}
