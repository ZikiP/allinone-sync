import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
let cachedData = null;

export function loadStudyData() {
  if (cachedData) return cachedData;
  const code = fs.readFileSync(path.join(ROOT, "js", "data.js"), "utf8");
  const win = {};
  new Function("window", code)(win);
  cachedData = win.STUDY_DATA;
  return cachedData;
}

export function dateKey(d = new Date()) {
  const x = d instanceof Date ? d : new Date(d);
  return x.getFullYear() + "-" + String(x.getMonth() + 1).padStart(2, "0") + "-" + String(x.getDate()).padStart(2, "0");
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function parseDateParts(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ""));
  if (!m) {
    const now = new Date();
    return { y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() };
  }
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

export function generateDailyPlan(state, dateStr = dateKey(), opts = {}) {
  const D = loadStudyData();
  const pointState = (state && state.pointState) || {};
  const { y, m, d } = parseDateParts(dateStr);
  const dateObj = new Date(y, m - 1, d);
  const dayNum = Math.floor(Date.UTC(y, m - 1, d) / 86400000);
  const reviewCap = opts.reviewCap || 6;
  const newPerBoard = opts.newPerBoard || 2;
  const checkPerBoard = opts.checkPerBoard || 1;

  const ordered = { gj: [], zc: [] };
  for (const mod of D.modules) {
    if (!ordered[mod.id]) continue;
    for (const cat of mod.children) {
      for (const p of cat.children) {
        if (D.points[p.id]) ordered[mod.id].push({ id: p.id, board: mod.id, category: cat.name });
      }
    }
  }
  const interleaved = [];
  const maxLen = Math.max(ordered.gj.length, ordered.zc.length);
  for (let i = 0; i < maxLen; i++) {
    if (ordered.gj[i]) interleaved.push(ordered.gj[i]);
    if (ordered.zc[i]) interleaved.push(ordered.zc[i]);
  }
  const st = id => pointState[id] || "";

  // 1) 优先复习：标记为「需复习」的考点，超出上限时按日期轮换
  const allReview = interleaved.filter(p => st(p.id) === "review");
  let reviewPicked = [];
  if (allReview.length <= reviewCap) {
    reviewPicked = allReview.slice();
  } else {
    const start = ((dayNum % allReview.length) + allReview.length) % allReview.length;
    for (let i = 0; i < reviewCap; i++) reviewPicked.push(allReview[(start + i) % allReview.length]);
  }

  // 2) 今日新学：公基、行测各按大纲顺序取 2 个未学考点
  const newGj = ordered.gj.filter(p => !st(p.id));
  const newZc = ordered.zc.filter(p => !st(p.id));
  const newPicked = [];
  for (let i = 0; i < newPerBoard; i++) {
    if (newGj[i]) newPicked.push(newGj[i]);
    if (newZc[i]) newPicked.push(newZc[i]);
  }

  // 3) 已掌握抽查：每个板块轮换抽 1 个，防止遗忘
  const okGj = ordered.gj.filter(p => st(p.id) === "ok");
  const okZc = ordered.zc.filter(p => st(p.id) === "ok");
  const checkPicked = [];
  const seen = new Set();
  const addPick = (arr, offset) => {
    if (!arr.length) return;
    const pick = arr[(((dayNum + offset) % arr.length) + arr.length) % arr.length];
    if (pick && !seen.has(pick.id)) {
      seen.add(pick.id);
      checkPicked.push(pick);
    }
  };
  for (let i = 0; i < checkPerBoard; i++) {
    addPick(okGj, i);
    addPick(okZc, i + 1);
  }
  if (!okZc.length && checkPicked.length < 2) addPick(okGj, 1);
  if (!okGj.length && checkPicked.length < 2) addPick(okZc, 2);

  const info = p => {
    const pt = D.points[p.id] || {};
    return { id: p.id, board: p.board, name: pt.name || p.id, category: p.category };
  };
  const unlearnedTotal = newGj.length + newZc.length;
  const sections = [
    {
      key: "review",
      title: "优先复习",
      hint: "标记过「需复习」的薄弱考点，先过一遍再学新的",
      tag: "需复习",
      items: reviewPicked.map(info),
      remaining: Math.max(0, allReview.length - reviewPicked.length),
      total: allReview.length,
    },
    {
      key: "new",
      title: "今日新学",
      hint: "按大纲顺序推进的未学考点，公基与行测均衡安排",
      tag: "新学",
      items: newPicked.map(info),
      remaining: Math.max(0, unlearnedTotal - newPicked.length),
      total: unlearnedTotal,
    },
    {
      key: "check",
      title: "已掌握抽查",
      hint: "从已掌握考点中轮换抽查，防止遗忘",
      tag: "抽查",
      items: checkPicked.map(info),
      remaining: 0,
      total: okGj.length + okZc.length,
    },
  ];
  const totalTasks = sections.reduce((a, s) => a + s.items.length, 0);
  return {
    date: dateStr,
    weekday: WEEKDAYS[dateObj.getDay()],
    generatedAt: new Date().toISOString(),
    generatedBy: opts.generatedBy || "daily-plan",
    summary: {
      totalTasks,
      reviewTotal: allReview.length,
      unlearnedGj: newGj.length,
      unlearnedZc: newZc.length,
      masteredTotal: okGj.length + okZc.length,
    },
    sections,
  };
}
