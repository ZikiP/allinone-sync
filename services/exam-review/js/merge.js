/**
 * 复习进度的条目级合并
 *
 * 浏览器（window.ExamMerge）与服务端（import 后读 globalThis.ExamMerge）共用同一份实现，
 * 保证两端合并结果一致。
 *
 * 数据分四类：
 *   pointState  考点掌握状态（值："ok" | "review"）
 *   newsRead    时政已读（存在即已读）
 *   stars       重点例题（存在即已标）
 *   dailyDone   每日任务打卡：{ 日期: { 任务id: true } }
 *
 * 每个条目带一个 updatedAt 版本号，删除以墓碑保留在 versions 里（值不存在、版本仍在）。
 * 合并规则：逐条目比较版本号，大者胜；版本号相同则「有值优先于删除」，
 * 两边都有不同值时按字符串序取较大者，保证交换律与幂等。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.ExamMerge = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SIMPLE = ["pointState", "newsRead", "stars"];
  const MAX_DAILY_DAYS = 14;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function isObj(v) {
    return !!v && typeof v === "object" && !Array.isArray(v);
  }

  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  }

  function emptyState() {
    return { pointState: {}, newsRead: {}, stars: {}, dailyDone: {} };
  }

  function emptyVersions() {
    return { pointState: {}, newsRead: {}, stars: {}, dailyDone: {} };
  }

  function emptyDoc() {
    return { state: emptyState(), versions: emptyVersions(), updatedAt: 0 };
  }

  function sanitizeState(raw) {
    const out = emptyState();
    if (!isObj(raw)) return out;

    if (isObj(raw.pointState)) {
      Object.keys(raw.pointState).sort().forEach((k) => {
        const v = raw.pointState[k];
        if (v === "ok" || v === "review") out.pointState[k] = v;
      });
    }

    for (const kind of ["newsRead", "stars"]) {
      if (!isObj(raw[kind])) continue;
      Object.keys(raw[kind]).sort().forEach((k) => {
        if (raw[kind][k]) out[kind][k] = true;
      });
    }

    if (isObj(raw.dailyDone)) {
      const dates = Object.keys(raw.dailyDone).filter((d) => DATE_RE.test(d)).sort().slice(-MAX_DAILY_DAYS);
      for (const date of dates) {
        const map = raw.dailyDone[date];
        if (!isObj(map)) continue;
        const items = Object.keys(map).filter((id) => map[id]).sort();
        if (!items.length) continue;
        out.dailyDone[date] = {};
        for (const id of items) out.dailyDone[date][id] = true;
      }
    }

    return out;
  }

  function cloneState(state) {
    const s = sanitizeState(state);
    return {
      pointState: { ...s.pointState },
      newsRead: { ...s.newsRead },
      stars: { ...s.stars },
      dailyDone: Object.fromEntries(Object.entries(s.dailyDone).map(([date, map]) => [date, { ...map }])),
    };
  }

  function cloneVersions(versions) {
    const out = emptyVersions();
    if (!isObj(versions)) return out;
    for (const kind of SIMPLE) {
      if (!isObj(versions[kind])) continue;
      Object.keys(versions[kind]).sort().forEach((k) => {
        const v = num(versions[kind][k]);
        if (v) out[kind][k] = v;
      });
    }
    if (isObj(versions.dailyDone)) {
      Object.keys(versions.dailyDone).sort().forEach((date) => {
        if (!DATE_RE.test(date) || !isObj(versions.dailyDone[date])) return;
        const map = {};
        Object.keys(versions.dailyDone[date]).sort().forEach((id) => {
          const v = num(versions.dailyDone[date][id]);
          if (v) map[id] = v;
        });
        if (Object.keys(map).length) out.dailyDone[date] = map;
      });
    }
    return out;
  }

  /** 只保留最近 MAX_DAILY_DAYS 个日期的打卡与版本 */
  function pruneDaily(state, versions) {
    const dates = new Set(
      [...Object.keys(state.dailyDone), ...Object.keys(versions.dailyDone)].filter((d) => DATE_RE.test(d)),
    );
    const keep = new Set([...dates].sort().slice(-MAX_DAILY_DAYS));
    for (const date of Object.keys(state.dailyDone)) {
      if (!keep.has(date)) delete state.dailyDone[date];
    }
    for (const date of Object.keys(versions.dailyDone)) {
      if (!keep.has(date)) delete versions.dailyDone[date];
    }
  }

  function pruneVersions(versions, state) {
    const st = sanitizeState(state);
    const src = cloneVersions(versions);
    const out = emptyVersions();
    for (const kind of SIMPLE) {
      Object.keys(src[kind]).forEach((k) => {
        out[kind][k] = src[kind][k];
      });
      // 有值却没有版本的条目补一个最小版本，避免被当成 0 而永远输
      Object.keys(st[kind]).forEach((k) => {
        if (!out[kind][k]) out[kind][k] = 1;
      });
    }
    const dates = new Set([...Object.keys(st.dailyDone), ...Object.keys(src.dailyDone)]);
    const keep = [...dates].sort().slice(-MAX_DAILY_DAYS);
    for (const date of keep) {
      const kept = { ...(src.dailyDone[date] || {}) };
      if (st.dailyDone[date]) {
        Object.keys(st.dailyDone[date]).forEach((id) => {
          if (!kept[id]) kept[id] = 1;
        });
      }
      if (Object.keys(kept).length) out.dailyDone[date] = kept;
    }
    return out;
  }

  function sanitizeVersions(raw, state, fallbackTs) {
    const st = sanitizeState(state);
    const fb = num(fallbackTs) || 1;
    const src = isObj(raw) ? raw : {};
    const out = cloneVersions(src);

    for (const kind of SIMPLE) {
      Object.keys(st[kind]).forEach((k) => {
        if (!out[kind][k]) out[kind][k] = fb;
      });
    }
    Object.keys(st.dailyDone).forEach((date) => {
      if (!out.dailyDone[date]) out.dailyDone[date] = {};
      Object.keys(st.dailyDone[date]).forEach((id) => {
        if (!out.dailyDone[date][id]) out.dailyDone[date][id] = fb;
      });
    });

    return pruneVersions(out, st);
  }

  function normalizeDoc(raw) {
    const src = isObj(raw) ? raw : {};
    const state = sanitizeState(src.state !== undefined ? src.state : src);
    const updatedAt = num(src.updatedAt) || 0;
    const versions = sanitizeVersions(src.versions, state, updatedAt || 1);
    const doc = { state, versions, updatedAt };
    pruneDaily(doc.state, doc.versions);
    return doc;
  }

  function maxVersion(versions) {
    let max = 0;
    for (const kind of SIMPLE) {
      for (const v of Object.values(versions[kind] || {})) {
        const n = num(v);
        if (n > max) max = n;
      }
    }
    for (const map of Object.values(versions.dailyDone || {})) {
      for (const v of Object.values(map || {})) {
        const n = num(v);
        if (n > max) max = n;
      }
    }
    return max;
  }

  function pickSimple(a, b, key, kind) {
    const av = a.versions[kind][key] || 0;
    const bv = b.versions[kind][key] || 0;
    const aHas = Object.prototype.hasOwnProperty.call(a.state[kind], key);
    const bHas = Object.prototype.hasOwnProperty.call(b.state[kind], key);
    const aVal = a.state[kind][key];
    const bVal = b.state[kind][key];

    if (bv > av) return { version: bv, has: bHas, value: bVal };
    if (bv < av) return { version: av, has: aHas, value: aVal };
    if (!av) return { version: 0, has: false, value: undefined };

    // 版本号相同：有值优先于删除；都有值则按字符串序取较大者，保证两端确定一致
    if (aHas && !bHas) return { version: av, has: true, value: aVal };
    if (bHas && !aHas) return { version: bv, has: true, value: bVal };
    if (aHas && bHas) {
      return JSON.stringify(aVal) >= JSON.stringify(bVal)
        ? { version: av, has: true, value: aVal }
        : { version: bv, has: true, value: bVal };
    }
    return { version: av, has: false, value: undefined };
  }

  function mergeDocs(a, b) {
    const A = normalizeDoc(a);
    const B = normalizeDoc(b);
    const out = emptyDoc();

    for (const kind of SIMPLE) {
      const keys = new Set([...Object.keys(A.versions[kind]), ...Object.keys(B.versions[kind])]);
      [...keys].sort().forEach((key) => {
        const picked = pickSimple(A, B, key, kind);
        if (!picked.version) return;
        out.versions[kind][key] = picked.version;
        if (picked.has) out.state[kind][key] = picked.value;
      });
    }

    const dates = new Set([...Object.keys(A.versions.dailyDone), ...Object.keys(B.versions.dailyDone)]);
    [...dates].sort().forEach((date) => {
      const aVer = A.versions.dailyDone[date] || {};
      const bVer = B.versions.dailyDone[date] || {};
      const items = new Set([...Object.keys(aVer), ...Object.keys(bVer)]);
      [...items].sort().forEach((id) => {
        const av = aVer[id] || 0;
        const bv = bVer[id] || 0;
        const aHas = Boolean(A.state.dailyDone[date] && A.state.dailyDone[date][id]);
        const bHas = Boolean(B.state.dailyDone[date] && B.state.dailyDone[date][id]);
        let version = 0;
        let has = false;
        if (bv > av) {
          version = bv;
          has = bHas;
        } else if (bv < av) {
          version = av;
          has = aHas;
        } else if (av) {
          version = av;
          has = aHas || bHas;
        }
        if (!version) return;
        if (!out.versions.dailyDone[date]) out.versions.dailyDone[date] = {};
        out.versions.dailyDone[date][id] = version;
        if (has) {
          if (!out.state.dailyDone[date]) out.state.dailyDone[date] = {};
          out.state.dailyDone[date][id] = true;
        }
      });
    });

    for (const date of Object.keys(out.state.dailyDone)) {
      if (!Object.keys(out.state.dailyDone[date]).length) delete out.state.dailyDone[date];
    }
    pruneDaily(out.state, out.versions);
    out.updatedAt = Math.max(A.updatedAt || 0, B.updatedAt || 0, maxVersion(out.versions));
    return out;
  }

  function canonical(value) {
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
    if (isObj(value)) {
      return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
    }
    return JSON.stringify(value);
  }

  /** 只比较状态与版本，不比较顶层 updatedAt */
  function docsEqual(a, b) {
    const A = normalizeDoc(a);
    const B = normalizeDoc(b);
    return canonical({ state: A.state, versions: A.versions }) === canonical({ state: B.state, versions: B.versions });
  }

  /** 对比保存前后的状态，为发生变化的条目打上新版本；删除也留墓碑版本 */
  function applyDiff(prevState, nextState, versions, ts) {
    const prev = sanitizeState(prevState);
    const next = sanitizeState(nextState);
    const stamp = num(ts) || Date.now();
    const out = cloneVersions(versions);

    for (const kind of SIMPLE) {
      const keys = new Set([...Object.keys(prev[kind]), ...Object.keys(next[kind]), ...Object.keys(out[kind])]);
      for (const key of keys) {
        if (prev[kind][key] !== next[kind][key]) out[kind][key] = stamp;
      }
    }

    const dates = new Set([...Object.keys(prev.dailyDone), ...Object.keys(next.dailyDone), ...Object.keys(out.dailyDone)]);
    for (const date of dates) {
      if (!DATE_RE.test(date)) continue;
      const pMap = prev.dailyDone[date] || {};
      const nMap = next.dailyDone[date] || {};
      const items = new Set([...Object.keys(pMap), ...Object.keys(nMap), ...Object.keys(out.dailyDone[date] || {})]);
      for (const id of items) {
        if (Boolean(pMap[id]) !== Boolean(nMap[id])) {
          if (!out.dailyDone[date]) out.dailyDone[date] = {};
          out.dailyDone[date][id] = stamp;
        }
      }
    }

    return pruneVersions(out, next);
  }

  return {
    MAX_DAILY_DAYS,
    emptyDoc,
    emptyState,
    emptyVersions,
    sanitizeState,
    sanitizeVersions,
    pruneVersions,
    normalizeDoc,
    mergeDocs,
    docsEqual,
    applyDiff,
    cloneState,
    cloneVersions,
    maxVersion,
  };
});
