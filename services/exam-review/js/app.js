(function () {
  "use strict";
  const D = window.STUDY_DATA;
  const KEY = "gd_exam_state_v2";
  const NAV_KEY = "gd_exam_nav_v1";
  const QMAP = {};
  D.questions.forEach(q => { q.key = q.year + "-" + q.no; QMAP[q.key] = q; });

  const BOARDS = {
    gj: { name: "公共基础知识", short: "公基", views: ["daily", "mind", "points", "examples", "forecast", "news"] },
    zc: { name: "行测（职业能力测验）", short: "行测", views: ["daily", "mind", "points", "examples", "forecast"] }
  };
  const VIEW_NAMES = { daily: "今日任务", mind: "思维导图", points: "知识点", examples: "例题", forecast: "2027预测", news: "时政速记" };
  const STATE_NAMES = { ok: "已掌握", review: "需复习" };
  function dateKey(d) {
    const x = d instanceof Date ? d : new Date();
    return x.getFullYear() + "-" + String(x.getMonth() + 1).padStart(2, "0") + "-" + String(x.getDate()).padStart(2, "0");
  }
  const EXAM_PLAN_DATE = "2027-03-15";
  function parseDateStr(s) {
    const p = String(s || "").split("-").map(Number);
    return new Date(p[0] || 1970, (p[1] || 1) - 1, p[2] || 1);
  }
  function dayDiff(a, b) { return Math.round((b.getTime() - a.getTime()) / 86400000); }
  function examWindowInfo() {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const exam = parseDateStr(EXAM_PLAN_DATE);
    const baseEnd = parseDateStr("2026-12-31");
    const coreEnd = parseDateStr("2027-02-28");
    const daysLeft = Math.max(0, dayDiff(today, exam));
    const phases = {
      base: { key: "base", title: "打基础 + 跟热点", period: "现在 — 2026 年底", order: 0 },
      core: { key: "core", title: "核心收口", period: "2027 年 1 月 — 2 月", order: 1 },
      review: { key: "review", title: "复盘与保温", period: "2027 年 2 月底 — 考前", order: 2 },
      after: { key: "after", title: "规划笔试日已过", period: "请按新考试安排调整基准日", order: 3 }
    };
    let phase, hint = "";
    if (today > exam) {
      phase = phases.after;
      hint = "规划基准日已过，可按实际考试安排调整规划基准。";
    } else if (today <= baseEnd) {
      phase = phases.base;
      hint = "距离进入「核心收口期」还有 " + Math.max(1, dayDiff(today, parseDateStr("2027-01-01"))) + " 天。";
    } else if (today <= coreEnd) {
      phase = phases.core;
      hint = "距离进入「复盘保温期」还有 " + Math.max(1, dayDiff(today, parseDateStr("2027-03-01"))) + " 天，重点攻克 2027 年 1—2 月新发布文件。";
    } else {
      phase = phases.review;
      hint = "已经进入考前冲刺，不再铺开新内容，反复回顾易混表述与核心专题。";
    }
    const start = parseDateStr("2026-03-01");
    const span = Math.max(1, dayDiff(start, exam));
    const pct = Math.max(0, Math.min(100, dayDiff(start, today) * 100 / span));
    return { today, exam, phase, phases, hint, daysLeft, pct };
  }
  function newsWindowOf(n) {
    const d = String(n.date || "");
    if (d >= "2026-07-01" && d <= "2027-02-28") return { key: "core", label: "精通窗口" };
    if (d >= "2026-03-01" && d < "2026-07-01") return { key: "base", label: "熟悉窗口" };
    if (d > "2027-02-28") return { key: "sprint", label: "冲刺窗口" };
    return { key: "long", label: "参考" };
  }
  const CAT_COLORS = {
    "gj-zz": "#2563eb", "gj-fl": "#dc2626", "gj-gd": "#059669", "gj-mz": "#7c3aed",
    "gj-rw": "#d97706", "gj-kj": "#0891b2", "gj-ll": "#be185d", "gj-gw": "#64748b",
    "yy": "#2563eb", "sl": "#7c3aed", "pd": "#059669", "zl": "#d97706"
  };
  const LEVEL_CLS = {
    "必考": "lv-must", "高频": "lv-high", "中频": "lv-mid",
    "低频备查": "lv-low", "2027预测": "lv-fc"
  };

  const M = window.ExamMerge;
  const VKEY = "gd_exam_versions_v1";

  function normalize(s) {
    const base = M.sanitizeState(s);
    const out = { pointState: {}, newsRead: base.newsRead, stars: base.stars, dailyDone: base.dailyDone };
    Object.keys(base.pointState).forEach(k => {
      if (D.points[k]) out.pointState[k] = base.pointState[k];
    });
    return out;
  }
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY));
      if (s) return normalize(s);
    } catch (e) {}
    try {
      const old = JSON.parse(localStorage.getItem("gd_exam_state_v1"));
      if (old && old.pointRead) {
        const m = { pointState: {}, newsRead: old.newsRead || {}, stars: {} };
        Object.keys(old.pointRead).forEach(k => { if (old.pointRead[k] && D.points[k]) m.pointState[k] = "ok"; });
        return normalize(m);
      }
    } catch (e) {}
    return normalize(null);
  }
  function loadVersions(state) {
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(VKEY)); } catch (e) {}
    let localAt = 0;
    try { localAt = Number(localStorage.getItem(KEY + "_at") || 0); } catch (e) {}
    return M.sanitizeVersions(raw, state, localAt || 1);
  }
  let S = load();
  let V = loadVersions(S);
  let lastState = M.cloneState(S);
  let syncTimer = null;
  let pushRetries = 0;
  let progressReady = false;

  function persistLocal(ts) {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
      localStorage.setItem(VKEY, JSON.stringify(V));
      localStorage.setItem(KEY + "_at", String(ts || Date.now()));
    } catch (e) {}
  }
  function localDoc() {
    let localAt = 0;
    try { localAt = Number(localStorage.getItem(KEY + "_at") || 0); } catch (e) {}
    return { state: S, versions: V, updatedAt: localAt };
  }
  function adoptDoc(doc, ts) {
    const next = normalize(doc.state);
    const nextV = M.pruneVersions(M.cloneVersions(doc.versions), next);
    const same = M.docsEqual({ state: S, versions: V }, { state: next, versions: nextV });
    S = next;
    V = nextV;
    lastState = M.cloneState(S);
    if (same) return false;
    persistLocal(ts || doc.updatedAt || Date.now());
    return true;
  }
  function save() {
    const now = Date.now();
    V = M.applyDiff(lastState, S, V, now);
    lastState = M.cloneState(S);
    persistLocal(now);
    pushRetries = 0;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => pushProgress(now), 500);
  }
  async function pushProgress(ts) {
    const updatedAt = ts || Date.now();
    try {
      const r = await fetch("api/progress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: S, versions: V, updatedAt })
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      pushRetries = 0;
      if (data && data.state) {
        const serverDoc = M.normalizeDoc(data);
        const merged = M.mergeDocs(serverDoc, localDoc());
        const adopted = adoptDoc(merged, serverDoc.updatedAt || updatedAt);
        if (adopted) {
          render();
          if (VIEW === "daily") loadDailyPlan(true);
        }
        if (!M.docsEqual(serverDoc, merged)) {
          if (syncTimer) clearTimeout(syncTimer);
          syncTimer = setTimeout(() => pushProgress(Date.now()), 300);
        }
      }
    } catch (e) {
      if (pushRetries < 5) {
        pushRetries += 1;
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(() => pushProgress(Date.now()), 5000);
      }
    }
  }
  async function syncProgress() {
    let serverDoc = M.emptyDoc();
    let gotServer = false;
    try {
      const r = await fetch("api/progress", { cache: "no-store" });
      if (r.ok) {
        serverDoc = M.normalizeDoc(await r.json());
        gotServer = true;
      }
    } catch (e) {}
    if (!gotServer) return { adopted: false, changed: false };
    const merged = M.mergeDocs(serverDoc, localDoc());
    const adopted = adoptDoc(merged, serverDoc.updatedAt);
    const needPush = !M.docsEqual(serverDoc, merged);
    if (needPush) await pushProgress(Date.now());
    return { adopted, changed: adopted || needPush };
  }
  function exportProgress() {
    const payload = { app: "gd-exam", version: 2, exportedAt: new Date().toISOString(), state: S };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "gd_exam_progress_" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function importProgressFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(String(reader.result || ""));
        const raw = data && data.state ? data.state : data;
        S = normalize(raw);
        save();
        render();
        alert("进度已导入");
      } catch (e) {
        alert("导入失败：文件不是有效的进度备份");
      }
    };
    reader.readAsText(file, "utf-8");
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function hl(text, keys) {
    let s = esc(text);
    if (!keys || !keys.length) return s;
    const list = keys.slice().sort((a, b) => b.length - a.length)
      .map(k => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).filter(Boolean);
    if (!list.length) return s;
    return s.replace(new RegExp("(" + list.join("|") + ")", "g"), "<mark>$1</mark>");
  }
  function pstate(pid) { return S.pointState[pid] || ""; }
  function boardPoints(board) { return Object.values(D.points).filter(p => p.moduleId === board); }
  function catColor(cid) { return CAT_COLORS[cid] || "#64748b"; }
  function lvPill(p) {
    const lv = p.level || p.freq || "中频";
    return '<span class="pill ' + (LEVEL_CLS[lv] || "lv-mid") + '">' + esc(lv) + '</span>';
  }
  function isBoardQ(board, q) { return board === "gj" ? q.section === "公基" : q.section !== "公基"; }
  function stripOptPrefix(v) {
    return String(v == null ? "" : v).replace(/^\s*[A-D]\s*[.、．:：]\s*/, "");
  }
  function letterObj(arr) {
    const o = {};
    (arr || []).forEach((v, i) => { o["ABCD"[i]] = stripOptPrefix(v); });
    return o;
  }
  function optsOf(ex) { return ex.qtype === "判断题" ? { A: "正确", B: "错误" } : ex.options; }
  function exButtonLabel(ex) {
    const name = ex.src === "真题" ? ex.year + "年" + ex.no + "题" : "精编·" + ex.qtype;
    return name + (S.stars[ex.key] ? " ★" : "");
  }

  /* 统一例题池：真题 + 精编例题 */
  const EXALL = { gj: [], zc: [] };
  ["gj", "zc"].forEach(board => {
    D.questions.filter(q => isBoardQ(board, q)).forEach(q => {
      EXALL[board].push({
        key: q.key, src: "真题", qtype: q.qtype, stem: q.stem, options: q.options,
        answer: q.answer, material: q.material, stem_imgs: q.stem_imgs, stem_parts: q.stem_parts,
        option_imgs: q.option_imgs, material_imgs: q.material_imgs,
        pointIds: q.pointIds || [], year: q.year, no: q.no, section: q.section
      });
    });
    boardPoints(board).forEach(p => {
      (p.ex || []).forEach((e, i) => {
        EXALL[board].push({
          key: "EX-" + p.id + "-" + i, src: "精编例题", qtype: e.t, stem: e.q,
          options: letterObj(e.o), answer: e.a, explain: e.e,
          pointIds: [p.id], pointName: p.name
        });
      });
    });
  });

  function loadNav() {
    try {
      const n = JSON.parse(localStorage.getItem(NAV_KEY));
      if (!n || typeof n !== "object") return null;
      if (n.date !== dateKey()) return null;
      if (!BOARDS[n.board] || BOARDS[n.board].views.indexOf(n.view) < 0) return null;
      if (!D.points[n.point] || D.points[n.point].moduleId !== n.board) return null;
      return n;
    } catch (e) { return null; }
  }
  const savedNav = loadNav();
  const DEFAULT_VIEW = location.protocol === "file:" ? "mind" : "daily";
  let BOARD = savedNav ? savedNav.board : "gj";
  let VIEW = savedNav ? savedNav.view : DEFAULT_VIEW;
  let curPoint = savedNav ? savedNav.point : "sz-xinzhixiang";
  function saveNav() {
    try { localStorage.setItem(NAV_KEY, JSON.stringify({ board: BOARD, view: VIEW, point: curPoint, date: dateKey() })); } catch (e) {}
  }
  let mindFilter = "all", ptSearch = "", ptLevel = "all", ptBasisOnly = false;
  const mindOpen = {};
  let exFilter = { cat: "", pid: "", qtype: "", year: "", src: "", star: false };
  let exLimit = 12, exReveal = {};
  let newsScope = "all";

  function renderBoards() {
    document.body.dataset.board = BOARD;
    document.querySelectorAll("#boards button").forEach(b => b.classList.toggle("active", b.dataset.board === BOARD));
    const pts = boardPoints(BOARD);
    const ok = pts.filter(p => pstate(p.id) === "ok").length;
    const rv = pts.filter(p => pstate(p.id) === "review").length;
    document.getElementById("topbar-status").textContent =
      BOARDS[BOARD].short + "：已掌握 " + ok + "/" + pts.length + " · 需复习 " + rv +
      " · 重点例题 " + EXALL[BOARD].filter(e => S.stars[e.key]).length;
  }
  function renderSubbar() {
    const views = BOARDS[BOARD].views;
    if (views.indexOf(VIEW) < 0) VIEW = views.indexOf("mind") >= 0 ? "mind" : views[0];
    document.getElementById("views").innerHTML = views.map(v =>
      '<button data-view="' + v + '" class="' + (v === VIEW ? "active" : "") + '">' +
      VIEW_NAMES[v] + (v === "forecast" ? '<span class="fc-dot">●</span>' : '') + '</button>').join("");
    document.querySelectorAll("#views button").forEach(b => b.onclick = () => { VIEW = b.dataset.view; render(); window.scrollTo(0, 0); });
    document.getElementById("subbar-tip").textContent = VIEW === "daily" ?
      "每天 07:30 自动生成 · 覆盖公基与行测" :
      (BOARD === "gj" ? "公基 30 题 · 99 考点 · 政治时政约 56%" : "行测 70 题 · 95 考点 · 言语20+数量15+判断25+资料10");
  }
  function capture() {
    const box = document.querySelector(".pt-list");
    const a = document.activeElement;
    return {
      y: window.scrollY,
      listTop: box ? box.scrollTop : 0,
      focusId: a && a.id ? a.id : "",
      selStart: a && typeof a.selectionStart === "number" ? a.selectionStart : null,
      selEnd: a && typeof a.selectionEnd === "number" ? a.selectionEnd : null
    };
  }
  function restore(c) {
    if (!c) return;
    const box = document.querySelector(".pt-list");
    if (box) box.scrollTop = c.listTop;
    const el = c.focusId ? document.getElementById(c.focusId) : null;
    if (el) {
      el.focus({ preventScroll: true });
      if (c.selStart !== null && typeof el.setSelectionRange === "function") {
        try { el.setSelectionRange(c.selStart, c.selEnd); } catch (e) {}
      }
    }
    if (Math.abs(window.scrollY - c.y) > 1) window.scrollTo(0, c.y);
  }
  function render(opts) {
    const c = opts && opts.keep ? capture() : null;
    renderBoards();
    renderSubbar();
    const box = document.getElementById("main");
    if (VIEW === "daily") box.innerHTML = viewDaily();
    if (VIEW === "mind") box.innerHTML = viewMind();
    if (VIEW === "points") box.innerHTML = viewPoints();
    if (VIEW === "examples") box.innerHTML = viewExamples();
    if (VIEW === "forecast") box.innerHTML = viewForecast(fCountSafe());
    if (VIEW === "news") box.innerHTML = viewNews();
    bindView();
    restore(c);
    saveNav();
  }
  const rerender = () => render({ keep: true });
  function ensurePointVisible() {
    const box = document.querySelector(".pt-list");
    const btn = box && box.querySelector("button.active");
    if (!box || !btn) return;
    const top = btn.offsetTop - box.offsetTop;
    if (top < box.scrollTop || top + btn.offsetHeight > box.scrollTop + box.clientHeight) {
      box.scrollTop = Math.max(0, top - box.clientHeight / 3);
    }
  }
  function fCountSafe() { return D.forecast.items.filter(f => f.board === BOARD).length; }
  document.querySelectorAll("#boards button").forEach(b => b.onclick = () => {
    BOARD = b.dataset.board;
    VIEW = "mind";
    const pts = boardPoints(BOARD);
    if (!pts.some(p => p.id === curPoint)) curPoint = pts[0].id;
    exFilter = { cat: "", pid: "", qtype: "", year: "", src: "", star: false };
    exReveal = {};
    exLimit = 12;
    render();
    window.scrollTo(0, 0);
  });

  /* ---------- 思维导图 ---------- */
  let mindLayout = null;
  function mindLeaves(cat) {
    return cat.children.filter(p => {
      if (mindFilter === "all") return true;
      if (mindFilter === "core") return p.level === "必考" || p.level === "高频";
      if (mindFilter === "2027预测") return p.level === "2027预测" || !!p.forecast;
      return pstate(p.id) === mindFilter;
    });
  }
  function catStats(cat) {
    let ok = 0, rv = 0;
    cat.children.forEach(p => {
      const st = pstate(p.id);
      if (st === "ok") ok++;
      else if (st === "review") rv++;
    });
    return { total: cat.children.length, ok, rv, un: cat.children.length - ok - rv };
  }
  function mindSVG() {
    const mod = D.modules.find(m => m.id === BOARD);
    const cats = mod.children.map(cat => ({ cat, leaves: mindLeaves(cat) })).filter(x => x.leaves.length);
    if (!cats.length) { mindLayout = null; return '<div class="card muted">当前筛选下没有考点。</div>'; }

    const ROW = 36, GAP = 16, CAT_H = 72, ROOT_H = 84;
    const blocks = cats.map(x => Math.max(CAT_H, mindOpen[x.cat.id] !== false ? x.leaves.length * ROW - 6 : CAT_H));
    const total = blocks.reduce((a, b) => a + b + GAP, 0) - GAP;
    const W = 1260;
    const RX = 24, RW = 176, CX = 248, CW = 236, LX = 528, LW = 708;
    const H = Math.max(460, total + 48);
    const rootCenter = Math.min(H / 2, 310);
    const rootY = rootCenter - ROOT_H / 2, rMid = rootCenter;
    let y = (H - total) / 2;
    const parts = [];
    const pts = boardPoints(BOARD);
    const ok = pts.filter(p => pstate(p.id) === "ok").length;
    const rv = pts.filter(p => pstate(p.id) === "review").length;
    const denom = pts.length || 1;
    mindLayout = { width: W, height: H, cats: {} };

    parts.push('<g class="node root"><rect x="' + RX + '" y="' + rootY + '" width="' + RW + '" height="' + ROOT_H + '" rx="14"/>');
    parts.push('<text class="rt" x="' + (RX + RW / 2) + '" y="' + (rootY + 30) + '" text-anchor="middle" font-size="19">' + esc(BOARDS[BOARD].short) + '</text>');
    parts.push('<text x="' + (RX + RW / 2) + '" y="' + (rootY + 51) + '" text-anchor="middle" font-size="11" opacity=".9">' + pts.length + ' 考点 · 掌握 ' + ok + ' · 需复习 ' + rv + '</text>');
    const rbarX = RX + 18, rbarW = RW - 36, rbarY = rootY + 63;
    parts.push('<rect x="' + rbarX + '" y="' + rbarY + '" width="' + rbarW + '" height="5" rx="2.5" fill="rgba(255,255,255,.28)"/>');
    if (ok) parts.push('<rect x="' + rbarX + '" y="' + rbarY + '" width="' + (rbarW * ok / denom) + '" height="5" rx="2.5" fill="#86efac"/>');
    if (rv) parts.push('<rect x="' + (rbarX + rbarW * ok / denom) + '" y="' + rbarY + '" width="' + (rbarW * rv / denom) + '" height="5" rx="2.5" fill="#fca5a5"/>');
    parts.push('</g>');

    cats.forEach((x, ci) => {
      const color = catColor(x.cat.id), bh = blocks[ci];
      const expanded = mindOpen[x.cat.id] !== false;
      const cMid = y + bh / 2;
      const cy = cMid - CAT_H / 2;
      const st = catStats(x.cat);
      const nameFs = x.cat.name.length > 15 ? 12 : 13;
      const weightLines = wrapText(x.cat.weight || "", CW - 28, 10).slice(0, 2);
      const barW = CW - 28 - 58;
      mindLayout.cats[x.cat.id] = { y: cMid };
      parts.push('<path class="link" stroke="' + color + '" d="M' + (RX + RW) + ' ' + rMid + ' C' + (RX + RW + 32) + ' ' + rMid + ',' + (CX - 32) + ' ' + cMid + ',' + CX + ' ' + cMid + '"/>');
      parts.push('<g class="node cat" data-cat="' + x.cat.id + '"><title>' + esc(x.cat.name + "：" + (x.cat.weight || "") + "；已掌握 " + st.ok + "/" + st.total + "，需复习 " + st.rv + "。点击折叠/展开") + '</title>' +
        '<rect x="' + CX + '" y="' + cy + '" width="' + CW + '" height="' + CAT_H + '" rx="11" fill="' + color + '12" stroke="' + color + '"/>' +
        '<text class="ct" x="' + (CX + 14) + '" y="' + (cy + 20) + '" font-size="' + nameFs + '" fill="' + color + '">' + (expanded ? "▾ " : "▸ ") + esc(x.cat.name) + '</text>' +
        weightLines.map((w, wi) => '<text class="cw" x="' + (CX + 14) + '" y="' + (cy + 36 + wi * 11) + '">' + esc(w) + '</text>').join("") +
        '<rect x="' + (CX + 14) + '" y="' + (cy + 58) + '" width="' + barW + '" height="5" rx="2.5" fill="#e8edf5"/>' +
        (st.ok ? '<rect x="' + (CX + 14) + '" y="' + (cy + 58) + '" width="' + (barW * st.ok / (st.total || 1)) + '" height="5" rx="2.5" fill="#22c55e"/>' : '') +
        (st.rv ? '<rect x="' + (CX + 14 + barW * st.ok / (st.total || 1)) + '" y="' + (cy + 58) + '" width="' + (barW * st.rv / (st.total || 1)) + '" height="5" rx="2.5" fill="#f87171"/>' : '') +
        '<text class="cp" x="' + (CX + CW - 14) + '" y="' + (cy + 63) + '" text-anchor="end" fill="' + color + '">掌握 ' + st.ok + '/' + st.total + '</text>' +
        '</g>');

      if (expanded) {
        x.leaves.forEach((p, li) => {
          const ly = y + li * ROW, lMid = ly + 15, pst = pstate(p.id);
          const fc = p.level === "2027预测" || !!p.forecast;
          parts.push('<path class="link" stroke="' + color + '" d="M' + (CX + CW) + ' ' + cMid + ' C' + (CX + CW + 32) + ' ' + cMid + ',' + (LX - 32) + ' ' + lMid + ',' + LX + ' ' + lMid + '"/>');
          parts.push('<g class="node leaf ' + pst + '" data-point="' + p.id + '">' +
            '<title>' + esc(p.name) + (pst ? '（' + STATE_NAMES[pst] + '）' : '') + ' · 点击查看知识点</title>' +
            '<rect x="' + LX + '" y="' + ly + '" width="' + LW + '" height="30" rx="9"/>' +
            '<circle class="dot" cx="' + (LX + 16) + '" cy="' + (ly + 15) + '" r="4"/>' +
            (fc ? '<text class="fc" x="' + (LX + 29) + '" y="' + (ly + 20) + '" font-size="13">★</text>' : '') +
            '<text x="' + (LX + (fc ? 45 : 31)) + '" y="' + (ly + 20) + '" font-size="13">' + esc(p.name) + '</text>' +
            '<text class="meta" x="' + (LX + LW - 14) + '" y="' + (ly + 20) + '" text-anchor="end">' +
            (p.refs.length ? p.refs.length + '真题' : '') + (p.ex && p.ex.length ? (p.refs.length ? ' + ' : '') + p.ex.length + '精编' : '') +
            (pst ? ' · ' + STATE_NAMES[pst] : '') + '</text></g>');
        });
      }
      y += bh + GAP;
    });
    return '<svg class="mind-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(BOARDS[BOARD].short) + '思维导图">' + parts.join("") + '</svg>';
  }
  function mindTree() {
    const mod = D.modules.find(m => m.id === BOARD);
    return mod.children.map(cat => {
      const color = catColor(cat.id);
      const leaves = mindLeaves(cat);
      if (!leaves.length) return "";
      const open = mindOpen[cat.id] !== false;
      const st = catStats(cat);
      const okW = st.total ? st.ok * 100 / st.total : 0;
      const rvW = st.total ? st.rv * 100 / st.total : 0;
      return '<div class="mind-cat" id="mindcat-' + cat.id + '"><div class="mind-cat-title" style="color:' + color + ';background:' + color + '14" data-toggle="' + cat.id + '">' +
        '<div class="mct-main">' + (open ? "▾ " : "▸ ") + esc(cat.name) + ' <span class="small muted">' + leaves.length + '个考点</span></div>' +
        '<div class="mct-prog"><span>掌握 ' + st.ok + '/' + st.total + '</span><span class="mct-bar"><i style="width:' + okW + '%;background:#22c55e"></i><i style="width:' + rvW + '%;background:#f87171"></i></span></div></div>' +
        (open ? '<div class="mind-leaves">' + leaves.map(p => {
          const pst = pstate(p.id), fc = p.level === "2027预测" || !!p.forecast;
          return '<button class="leaf ' + pst + '" data-point="' + p.id + '"><span class="dot"></span>' +
            (fc ? '<span style="color:#e11d48">★</span>' : '') + esc(p.name) +
            '<span class="cnt">' + ((p.refs.length ? p.refs.length + '真' : '') + (p.ex && p.ex.length ? '+' + p.ex.length + '编' : '')) + '</span></button>';
        }).join("") + '</div>' : '') + '</div>';
    }).join("");
  }
  function viewMind() {
    const mod = D.modules.find(m => m.id === BOARD);
    const pts = boardPoints(BOARD);
    const ok = pts.filter(p => pstate(p.id) === "ok").length;
    const rv = pts.filter(p => pstate(p.id) === "review").length;
    const un = pts.length - ok - rv;
    const pct = pts.length ? Math.round(ok * 100 / pts.length) : 0;
    const allExpanded = mod.children.every(c => mindOpen[c.id] !== false);
    const contPt = D.points[curPoint] && D.points[curPoint].moduleId === BOARD ? D.points[curPoint] : pts[0];
    const chips = mod.children.map(c => {
      const st = catStats(c);
      return '<button class="cat-chip" data-jumpcat="' + c.id + '" style="--c:' + catColor(c.id) + '"><i></i>' + esc(c.name) +
        '<span class="n">' + st.ok + '/' + st.total + '</span></button>';
    }).join("");
    return '<div class="card mind-panel"><div class="mind-head-row">' +
      '<div><h2>' + esc(BOARDS[BOARD].name) + ' · 思维导图</h2>' +
      '<div class="small muted">节点颜色＝复习状态；点击分类节点可折叠或展开，点击考点进入知识点卡。</div></div>' +
      '<div class="row mind-tools">' +
      '<label>筛选 <select id="mind-filter">' +
      '<option value="all">全部考点</option><option value="core">必考 + 高频</option><option value="2027预测">2027 预测相关</option>' +
      '<option value="ok">仅已掌握</option><option value="review">仅需复习</option><option value="">仅未学</option>' +
      '</select></label>' +
      '<button class="btn btn-sm" id="mind-toggle-all">' + (allExpanded ? "全部收起" : "全部展开") + '</button>' +
      '<button class="btn btn-sm" id="progress-export" title="把学习进度导出为 JSON 备份">导出进度</button>' +
      '<button class="btn btn-sm" id="progress-import" title="从 JSON 备份恢复学习进度">导入进度</button>' +
      '<button class="btn btn-sm" id="progress-reset" title="清空本机全部学习进度">清空进度</button>' +
      '<input type="file" id="progress-file" accept="application/json,.json" hidden>' +
      '</div></div>' +
      '<div class="mp-wrap">' +
      '<div class="row mp-row"><div class="row mp-stats">' +
      '<span class="pill ok">已掌握 ' + ok + '</span><span class="pill bad">需复习 ' + rv + '</span><span class="pill">未学 ' + un + '</span>' +
      '<span class="mp-pct">掌握率 ' + pct + '%</span><span class="pill lv-fc">★ 2027预测</span></div>' +
      '<button class="btn btn-sm btn-primary" id="mind-continue">继续学习：' + esc(contPt.name) + ' →</button></div>' +
      '<div class="mp-track"><span class="mp-ok" style="width:' + (pts.length ? ok * 100 / pts.length : 0) + '%"></span><span class="mp-rv" style="width:' + (pts.length ? rv * 100 / pts.length : 0) + '%"></span></div>' +
      '</div>' +
      '<div class="cat-chips">' + chips + '</div></div>' +
      mindSVG() + '<div class="card mind-tree">' + mindTree() + '</div>';
  }

  /* ---------- 每日复习任务 ---------- */
  let dailyPlan = null, dailyError = "", dailyLoading = false;
  async function loadDailyPlan(forceRefresh) {
    if (dailyLoading) return;
    dailyLoading = true;
    try {
      const r = await fetch("api/daily" + (forceRefresh ? "?refresh=1" : ""), { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const plan = await r.json();
      if (!plan || !Array.isArray(plan.sections)) throw new Error("清单格式不正确");
      dailyPlan = plan;
      dailyError = "";
    } catch (e) {
      dailyError = String((e && e.message) || e);
    } finally {
      dailyLoading = false;
    }
    if (VIEW === "daily") rerender();
  }
  function dailyDoneOf(date) { return (S.dailyDone && S.dailyDone[date]) || {}; }
  function viewDaily() {
    if (dailyError) {
      return '<div class="card daily-state"><h2>今日复习任务</h2><div class="muted" style="margin:8px 0">清单加载失败：' + esc(dailyError) +
        '</div><div class="row"><button class="btn btn-sm btn-primary" id="daily-retry">重新加载</button><button class="btn btn-sm" id="daily-to-mind">先去思维导图 →</button></div></div>';
    }
    if (!dailyPlan) {
      return '<div class="card daily-state"><h2>今日复习任务</h2><div class="muted" style="margin-top:8px">' +
        (progressReady ? "正在生成今日清单…" : "正在同步学习进度…") + '</div></div>';
    }
    const plan = dailyPlan;
    const doneMap = dailyDoneOf(plan.date);
    const sections = plan.sections.map(s => Object.assign({}, s, { items: (s.items || []).filter(it => it && D.points[it.id]) }));
    const allItems = sections.reduce((a, s) => a.concat(s.items), []);
    const doneCount = allItems.filter(it => doneMap[it.id]).length;
    const total = allItems.length;
    const pct = total ? Math.round(doneCount * 100 / total) : 0;
    const boardName = b => BOARDS[b] ? BOARDS[b].short : "";
    const sectionsHtml = sections.map(s => {
      const itemsHtml = s.items.length ? s.items.map(it => {
        const pt = D.points[it.id];
        const done = !!doneMap[it.id];
        const st = pstate(it.id);
        const statusPill = st === "ok" ? '<span class="pill ok">已掌握</span>' : st === "review" ? '<span class="pill bad">需复习</span>' : '<span class="pill">未学</span>';
        const tagCls = s.key === "review" ? "bad" : s.key === "check" ? "ok" : "acc";
        const mod = D.modules.find(m => m.id === pt.moduleId);
        const cat = mod ? mod.children.find(c => c.name === pt.categoryName) : null;
        const color = catColor(cat ? cat.id : "");
        return '<div class="daily-item' + (done ? " done" : "") + '">' +
          '<button class="di-check' + (done ? " on" : "") + '" data-daily-check="' + it.id + '" title="' + (done ? "取消完成" : "标记完成") + '" aria-label="标记完成">' + (done ? "✓" : "") + '</button>' +
          '<div class="di-main">' +
          '<div class="di-meta"><span class="pill acc">' + esc(boardName(it.board)) + '</span>' +
          '<span class="di-cat" style="color:' + color + '">' + esc(pt.categoryName || it.category || "") + '</span>' +
          lvPill(pt) + '<span class="pill ' + tagCls + '">' + esc(s.tag || s.title) + '</span>' + statusPill + '</div>' +
          '<div class="di-name">' + esc(pt.name) + '</div>' +
          (pt.core ? '<div class="di-core">' + esc(pt.core) + '</div>' : '') +
          '</div>' +
          '<button class="btn btn-sm btn-primary di-go" data-daily-open="' + it.id + '">去复习 →</button>' +
          '</div>';
      }).join("") : '<div class="small muted ds-empty">' +
        (s.key === "review" ? "今天没有被标记为「需复习」的考点。" : s.key === "new" ? "该板块暂时没有未学考点，或已全部安排。" : "还没有已掌握考点可供抽查。") + '</div>';
      const remaining = Number(s.remaining || 0);
      let note = "";
      if (remaining > 0) {
        if (s.key === "review") note = '<div class="ds-note small muted">另有 ' + remaining + ' 个需复习考点未排入今日清单，可在「知识点」页筛选「需复习」继续处理。</div>';
        else if (s.key === "new") note = '<div class="ds-note small muted">还有 ' + remaining + ' 个未学考点，会按顺序在后续每日任务中安排。</div>';
      }
      return '<div class="card daily-section daily-' + s.key + '">' +
        '<div class="ds-head"><div class="ds-title"><span class="ds-dot"></span><h3>' + esc(s.title) + '</h3><span class="pill ' +
        (s.key === "review" ? "bad" : s.key === "check" ? "ok" : "acc") + '">' + s.items.length + ' 项</span></div>' +
        '<div class="small muted">' + esc(s.hint || "") + '</div></div>' +
        '<div class="daily-list">' + itemsHtml + '</div>' + note + '</div>';
    }).join("");
    return '<div class="card daily-hero">' +
      '<div class="daily-hero-row">' +
      '<div><div class="daily-date">' + esc(plan.date) + ' · ' + esc(plan.weekday || "") + '</div>' +
      '<h2>今日复习任务</h2>' +
      '<div class="small muted">清单每天 07:30 自动生成，学习进度自动同步；完成一项点左侧圆圈打卡。</div></div>' +
      '<div class="daily-progress">' +
      '<div class="daily-progress-num">已完成 <b>' + doneCount + '</b> / ' + total + '</div>' +
      '<div class="mp-track daily-track"><span class="mp-ok" style="width:' + pct + '%"></span></div>' +
      '<div class="small muted daily-pct">完成率 ' + pct + '%</div>' +
      '</div></div></div>' +
      (() => {
        const w = examWindowInfo();
        return '<div class="card daily-exam-strip"><div class="row">' +
          '<span class="pill acc">时政窗口</span>' +
          '<b>' + (w.daysLeft > 0 ? '距 2027-03-15 规划笔试还有 ' + w.daysLeft + ' 天' : '已到 2027-03-15 规划笔试日') + '</b>' +
          '<span class="small muted">当前阶段：' + esc(w.phase.title) + ' · ' + esc(w.hint) + '</span>' +
          '<span style="margin-left:auto"></span><button class="btn btn-sm" id="daily-to-news">去时政速记 →</button></div></div>';
      })() +
      sectionsHtml +
      '<div class="card daily-foot"><div class="small muted">学习建议：先清「优先复习」，再学「今日新学」，最后快速回忆「已掌握抽查」。在考点页标记「已掌握 / 需复习」后，第二天的清单会自动调整。</div></div>';
  }

  /* ---------- 知识点内层思维导图 ---------- */
  let ptMindOpen = true;
  const ptMindCollapsed = {};
  const MM_TONES = {
    core: { color: "#2563eb", bg: "#eff6ff" },
    what: { color: "#2563eb", bg: "#eff6ff" },
    how: { color: "#7c3aed", bg: "#f5f3ff" },
    trick: { color: "#d97706", bg: "#fffbeb" },
    keys: { color: "#0f766e", bg: "#f0fdfa" },
    basis: { color: "#64748b", bg: "#f8fafc" }
  };
  function parseWhatItems(text) {
    const raw = String(text || "");
    const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    let source = "";
    const items = [];
    const addItem = body => {
      body = String(body || "").trim().replace(/[。；;]\s*$/, "");
      if (!body) return;
      let label = "", detail = body;
      const ci = body.search(/[：:]/);
      if (ci > 0 && ci <= 14) {
        label = body.slice(0, ci).trim();
        detail = body.slice(ci + 1).trim();
      }
      items.push({ label, detail });
    };
    const numbered = /^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]/;
    const hasNumbered = lines.some(l => numbered.test(l));
    lines.forEach(line => {
      const sm = line.match(/^【原文依据】\s*(.*)$/);
      if (sm) { source = sm[1].trim().replace(/[。；;]\s*$/, ""); return; }
      if (hasNumbered) {
        const nm = line.match(/^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]\s*(.*)$/);
        addItem(nm ? nm[1] : line);
      } else {
        line.split(/；\s*/).forEach(seg => addItem(seg));
      }
    });
    if (!items.length && raw.trim()) addItem(raw);
    return { source, items };
  }
  function ptMindBranches(pt) {
    const parsed = parseWhatItems(pt.what);
    const list = [];
    if (pt.core) list.push({ key: "core", title: "核心结论", tone: "core", target: "s-core", leaves: [{ detail: pt.core, target: "s-core" }] });
    if (parsed.items.length) list.push({ key: "what", title: "考什么", tone: "what", target: "s-what", leaves: parsed.items.map(it => ({ label: it.label, detail: it.detail, target: "s-what" })) });
    if (pt.how) list.push({ key: "how", title: "怎么考", tone: "how", target: "s-how", leaves: [{ detail: pt.how, target: "s-how" }] });
    if (pt.trick) list.push({ key: "trick", title: "窍门 / 设错", tone: "trick", target: "s-trick", leaves: [{ detail: pt.trick, target: "s-trick" }] });
    if (pt.keys && pt.keys.length) list.push({ key: "keys", title: "关键词", tone: "keys", target: "s-keys", leaves: [{ detail: pt.keys.join(" · "), target: "s-keys" }] });
    let basisText = parsed.source || "";
    if (!basisText && pt.basis) {
      basisText = pt.basis.title || "";
      if (pt.basis.quote) basisText += "：「" + pt.basis.quote.slice(0, 60) + (pt.basis.quote.length > 60 ? "…" : "") + "」";
    }
    if (basisText) list.push({ key: "basis", title: "原文依据", tone: "basis", target: "s-basis", leaves: [{ detail: basisText, target: "s-basis" }] });
    return list;
  }
  function mmCharW(ch, fs) {
    const code = ch.charCodeAt(0);
    if (code > 255) return fs;
    if (ch === " ") return fs * 0.3;
    if ("ilI.,:;'|!()[]".indexOf(ch) >= 0) return fs * 0.34;
    return fs * 0.56;
  }
  function wrapText(text, maxW, fs) {
    const str = String(text == null ? "" : text).replace(/\r?\n/g, " ");
    const lines = [];
    const noStart = "，。；：、）》」』】！？%,.;:!?)";
    let cur = "", w = 0;
    for (const ch of str) {
      const cw = mmCharW(ch, fs);
      if (cur && w + cw > maxW) {
        if (noStart.indexOf(ch) >= 0) { cur += ch; lines.push(cur); cur = ""; w = 0; continue; }
        lines.push(cur); cur = ch; w = cw;
      } else {
        cur += ch; w += cw;
      }
    }
    if (cur) lines.push(cur);
    return lines.length ? lines : [""];
  }
  function ptMindSVG(pt, branches) {
    const W = 880;
    const RX = 10, RW = 136, BX = 180, BW = 132, LX = 346, LW = 522;
    const ROOT_FS = 13, B_FS = 12.5, L_FS = 12.5, LBL_FS = 12;
    const LPAD = 7, LINE_H = 17, LEAF_GAP = 8, BRANCH_GAP = 15, BRANCH_H = 40;
    const nameLines = wrapText(pt.name, RW - 20, ROOT_FS);
    const rootH = 24 + nameLines.length * 18;
    const maxTextW = LW - 24;
    const blocks = branches.map(b => {
      const collapsed = !!ptMindCollapsed[pt.id + "|" + b.key];
      const leafLayouts = collapsed ? [] : b.leaves.map(lf => {
        const lines = [];
        if (lf.label) wrapText(lf.label, maxTextW, LBL_FS).forEach(t => lines.push({ text: t, size: LBL_FS, bold: true, cls: "lbl" }));
        wrapText(lf.detail, maxTextW, L_FS).forEach(t => lines.push({ text: t, size: L_FS, bold: false, cls: "det" }));
        const h = Math.max(30, LPAD * 2 + lines.length * LINE_H);
        return { lf, lines, h };
      });
      const contentH = collapsed ? 0 : leafLayouts.reduce((a, l) => a + l.h, 0) + Math.max(0, leafLayouts.length - 1) * LEAF_GAP;
      return { b, collapsed, leafLayouts, contentH, bh: Math.max(contentH, BRANCH_H) };
    });
    const totalH = blocks.reduce((a, x) => a + x.bh, 0) + Math.max(0, blocks.length - 1) * BRANCH_GAP;
    const H = Math.max(180, totalH + 28);
    const rootY = Math.round((H - rootH) / 2), rMid = rootY + rootH / 2;
    const parts = [];
    parts.push('<g class="ptmm-root"><rect x="' + RX + '" y="' + rootY + '" width="' + RW + '" height="' + rootH + '" rx="12"/>');
    parts.push('<text class="sub" x="' + (RX + RW / 2) + '" y="' + (rootY + 18) + '" text-anchor="middle" font-size="10">' + esc(BOARDS[pt.moduleId].short) + ' · ' + esc(pt.level || pt.freq || "考点") + '</text>');
    nameLines.forEach((t, i) => {
      parts.push('<text class="nm" x="' + (RX + RW / 2) + '" y="' + (rootY + 38 + i * 18) + '" text-anchor="middle" font-size="' + ROOT_FS + '">' + esc(t) + '</text>');
    });
    parts.push('</g>');

    let y = (H - totalH) / 2;
    blocks.forEach(blk => {
      const tone = MM_TONES[blk.b.tone] || MM_TONES.what;
      const mid = y + blk.bh / 2;
      const by = mid - BRANCH_H / 2;
      const count = blk.b.leaves.length;
      parts.push('<path class="ptmm-link" stroke="' + tone.color + '" d="M' + (RX + RW) + ' ' + rMid + ' C' + (RX + RW + 22) + ' ' + rMid + ',' + (BX - 22) + ' ' + mid + ',' + BX + ' ' + mid + '"/>');
      parts.push('<g class="ptmm-branch" data-mmbranch="' + blk.b.key + '" style="color:' + tone.color + '"><title>' + (blk.collapsed ? "点击展开" : "点击折叠") + esc(blk.b.title) + '</title>' +
        '<rect x="' + BX + '" y="' + by + '" width="' + BW + '" height="' + BRANCH_H + '" rx="9" fill="' + tone.bg + '" stroke="' + tone.color + '"/>' +
        '<text class="bt" x="' + (BX + 11) + '" y="' + (by + 17) + '" font-size="' + B_FS + '" fill="' + tone.color + '">' + (blk.collapsed ? "▸ " : "▾ ") + esc(blk.b.title) + '</text>' +
        '<text class="bs" x="' + (BX + 11) + '" y="' + (by + 32) + '" font-size="10">' + (blk.collapsed ? "已折叠 · " + count + " 条" : count + " 条要点") + '</text></g>');
      if (!blk.collapsed) {
        let ly = y + (blk.bh - blk.contentH) / 2;
        blk.leafLayouts.forEach(lf => {
          const lMid = ly + lf.h / 2;
          parts.push('<path class="ptmm-link" stroke="' + tone.color + '" d="M' + (BX + BW) + ' ' + mid + ' C' + (BX + BW + 22) + ' ' + mid + ',' + (LX - 22) + ' ' + lMid + ',' + LX + ' ' + lMid + '"/>');
          parts.push('<g class="ptmm-leaf" data-mmjump="' + lf.lf.target + '" style="color:' + tone.color + '"><title>点击查看对应详解</title>' +
            '<rect x="' + LX + '" y="' + ly + '" width="' + LW + '" height="' + lf.h + '" rx="8"/>');
          lf.lines.forEach((ln, i) => {
            parts.push('<text class="' + ln.cls + '" x="' + (LX + 12) + '" y="' + (ly + LPAD + 12 + i * LINE_H) + '" font-size="' + ln.size + '"' + (ln.bold ? ' font-weight="700"' : '') + '>' + esc(ln.text) + '</text>');
          });
          parts.push('</g>');
          ly += lf.h + LEAF_GAP;
        });
      }
      y += blk.bh + BRANCH_GAP;
    });
    return '<svg class="pt-mind-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(pt.name) + '知识结构导图">' + parts.join("") + '</svg>';
  }
  function ptMindTree(pt, branches) {
    return '<div class="pt-mind-tree">' +
      '<div class="ptmt-root"><span class="pill">' + esc(BOARDS[pt.moduleId].short) + ' · ' + esc(pt.level || pt.freq || "考点") + '</span><b>' + esc(pt.name) + '</b></div>' +
      branches.map(b => {
        const tone = MM_TONES[b.tone] || MM_TONES.what;
        const collapsed = !!ptMindCollapsed[pt.id + "|" + b.key];
        return '<div class="ptmt-branch" style="--tone:' + tone.color + ';--tone-bg:' + tone.bg + '">' +
          '<button class="ptmt-head" data-mmbranch="' + b.key + '"><span class="arr">' + (collapsed ? "▸" : "▾") + '</span><b>' + esc(b.title) + '</b><span class="cnt">' + (collapsed ? "已折叠 · " : "") + b.leaves.length + ' 条</span></button>' +
          (collapsed ? '' : '<div class="ptmt-leaves">' + b.leaves.map(lf =>
            '<button class="ptmt-leaf" data-mmjump="' + lf.target + '">' +
            (lf.label ? '<b>' + esc(lf.label) + '</b>' : '') + '<span>' + esc(lf.detail) + '</span></button>').join("") + '</div>') +
          '</div>';
      }).join("") + '</div>';
  }
  function ptMindBlock(pt) {
    const branches = ptMindBranches(pt);
    const body = ptMindOpen ? '<div class="pt-mind-body">' + ptMindSVG(pt, branches) + ptMindTree(pt, branches) + '</div>' : '';
    return '<div class="pt-mind-block' + (ptMindOpen ? '' : ' collapsed') + '">' +
      '<div class="pt-mind-head">' +
      '<div class="pt-mind-title"><span class="pm-dot"></span>知识结构导图 <span class="small muted">先看导图抓框架，点击分支可折叠，点击要点定位详解</span></div>' +
      '<button class="btn btn-sm" id="ptmind-toggle">' + (ptMindOpen ? "收起导图" : "展开导图") + '</button></div>' +
      body + '</div>';
  }
  function jumpToAnchor(id) {
    let el = document.getElementById(id);
    if (!el && id === "s-basis") el = document.getElementById("s-what");
    if (!el) return;
    const y = el.getBoundingClientRect().top + window.scrollY - 150;
    window.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
    el.classList.remove("mm-flash");
    void el.offsetWidth;
    el.classList.add("mm-flash");
    setTimeout(() => el.classList.remove("mm-flash"), 1400);
  }
  function goPoint(delta) {
    const pts = boardPoints(BOARD);
    const idx = pts.findIndex(p => p.id === curPoint);
    if (idx < 0) return;
    curPoint = pts[(idx + delta + pts.length) % pts.length].id;
    render();
    ensurePointVisible();
    window.scrollTo(0, 0);
  }

  /* ---------- 知识点 ---------- */
  function openPoint(pid) {
    const p = D.points[pid];
    if (!p) return;
    BOARD = p.moduleId;
    curPoint = pid;
    VIEW = "points";
    ptSearch = ""; ptLevel = "all"; ptBasisOnly = false;
    render();
    ensurePointVisible();
    window.scrollTo(0, 0);
  }
  function viewPoints() {
    const pts = boardPoints(BOARD);
    if (!pts.some(p => p.id === curPoint)) curPoint = pts[0].id;
    const pt = D.points[curPoint];
    const mod = D.modules.find(m => m.id === BOARD);
    const color = catColor(pt.categoryName ? (mod.children.find(c => c.name === pt.categoryName) || {}).id : "");
    const list = pts.filter(p => {
      if (ptLevel !== "all" && p.level !== ptLevel) return false;
      if (ptBasisOnly && !p.basis) return false;
      if (ptSearch && (p.name + (p.core || "") + (p.keys || []).join("")).toLowerCase().indexOf(ptSearch.toLowerCase()) < 0) return false;
      return true;
    });
    const listHtml = mod.children.map(cat => {
      const items = cat.children.filter(p => list.some(x => x.id === p.id)).map(p =>
        '<button data-pid="' + p.id + '" class="' + (p.id === pt.id ? "active" : "") + '">' +
        (p.level === "2027预测" || p.forecast ? '<span style="color:#e11d48">★</span> ' : '') +
        esc(p.name) + (pstate(p.id) ? '<span class="st ' + (pstate(p.id) === "ok" ? "muted" : "bad") + '">' + STATE_NAMES[pstate(p.id)] + '</span>' : '') +
        '</button>').join("");
      return items ? '<div class="cat" style="color:' + catColor(cat.id) + ';border-color:' + catColor(cat.id) + '">' + esc(cat.name) + '</div>' + items : "";
    }).join("") || '<div class="small muted" style="padding:10px">无匹配考点</div>';
    const st = pstate(pt.id);
    const exList = EXALL[BOARD].filter(e => e.pointIds.indexOf(pt.id) >= 0);
    const ptIdx = pts.findIndex(p => p.id === pt.id);
    const prevPt = pts[(ptIdx - 1 + pts.length) % pts.length];
    const nextPt = pts[(ptIdx + 1) % pts.length];
    return '<div class="pt-layout"><div class="card pt-list">' +
      '<div class="row" style="gap:4px;flex-wrap:nowrap;margin-bottom:8px"><input class="search" id="pt-search" type="text" placeholder="搜索考点、关键词…" value="' + esc(ptSearch) + '" style="flex:1;min-width:0">' +
      (ptSearch ? '<button class="btn btn-sm" id="pt-clear" title="清除搜索">×</button>' : '') +
      '<button class="btn btn-sm ' + (ptBasisOnly ? "on-ok" : "") + '" id="pt-basis" title="仅看有原文依据的考点">原文</button></div>' +
      '<select id="pt-level" style="width:100%;margin-bottom:6px">' +
      ['all', '必考', '高频', '中频', '2027预测', '低频备查'].map(v =>
        '<option value="' + v + '"' + (ptLevel === v ? " selected" : "") + '>' + (v === "all" ? "全部考频（" + pts.length + "）" : v) + '</option>').join("") +
      '</select><div class="small muted" style="margin-bottom:4px">匹配 ' + list.length + ' / ' + pts.length + ' 个考点</div>' +
      listHtml + '</div>' +
      '<div class="card"><div class="pt-head"><div>' +
      '<span class="pill" style="color:' + color + ';background:' + color + '14">' + esc(pt.categoryName) + '</span> ' +
      lvPill(pt) + (pt.forecast ? ' <span class="pill lv-fc">★ 2027 高相关</span>' : '') +
      '<div class="pt-title">' + esc(pt.name) + '</div>' +
      (pt.core ? '<div class="core-strip" id="s-core">一句话记住：' + hl(pt.core, pt.keys) + '</div>' : '') +
      '</div><div class="row"><button class="btn btn-sm ' + (st === "ok" ? "on-ok" : "") + '" data-mark="ok">✓ 已掌握</button>' +
      '<button class="btn btn-sm ' + (st === "review" ? "on-review" : "") + '" data-mark="review">★ 需复习</button></div></div>' +
      ptMindBlock(pt) +
      '<div class="kw-row" id="s-keys">' + (pt.keys || []).map(k => '<span class="kw"># ' + esc(k) + '</span>').join("") + '</div>' +
      (pt.forecast ? '<div class="fc-box"><b>2027 预测：</b>' + esc(pt.forecast) + '</div>' : '') +
      '<div class="seg s-what" id="s-what"><div class="k">一、考什么</div><div>' + hl(pt.what, pt.keys) + '</div></div>' +
      '<div class="seg s-how" id="s-how"><div class="k">二、怎么考</div><div>' + hl(pt.how, pt.keys) + '</div></div>' +
      '<div class="seg s-trick" id="s-trick"><div class="k">三、解题窍门 / 设错规律</div><div>' + hl(pt.trick, pt.keys) + '</div></div>' +
      '<h3>四、例题（真题 ' + (pt.refs || []).length + ' 道 + 精编 ' + (pt.ex || []).length + ' 道）</h3>' +
      '<div class="small muted" style="margin-bottom:8px">点击题号展开题干与答案；「精编例题」为按考点补充的模拟例题，非历年真题。</div>' +
      '<div class="row">' + exList.map(e =>
        '<button class="btn btn-sm" data-ex="' + e.key + '">' + esc(exButtonLabel(e)) + '</button>').join("") +
      '</div><div id="pt-ex" style="margin-top:12px"></div>' +
      (exList.length ? '<div style="margin-top:10px"><button class="btn btn-sm" id="pt-more">在看题页查看本考点全部 ' + exList.length + ' 道例题 →</button></div>' : '') +
      (pt.basis ? '<div class="basis-box" id="s-basis"><div class="k">五、原文依据 / 官方出处</div>' +
        (pt.basis.quote ? '<blockquote>' + esc(pt.basis.quote) + '</blockquote>' : '') +
        '<div class="src">出处：' + esc(pt.basis.title) + ' · <a href="' + esc(pt.basis.url) + '" target="_blank" rel="noopener">查阅原文 ↗</a></div></div>' : '') +
      '<div class="pt-nav">' +
      '<button class="btn" id="pt-prev"><span class="pn-dir">← 上一考点</span><span class="pn-name">' + esc(prevPt.name) + '</span></button>' +
      '<button class="btn" id="pt-next"><span class="pn-dir">下一考点 →</span><span class="pn-name">' + esc(nextPt.name) + '</span></button>' +
      '</div><div class="small muted pt-nav-tip">按键盘 ← / → 也可以切换上一考点、下一考点</div>' +
      '</div></div>';
  }

  /* ---------- 例题 ---------- */
  function stemBody(ex) {
    if (Array.isArray(ex.stem_parts) && ex.stem_parts.length) {
      return ex.stem_parts.map(seg => {
        if (typeof seg === "string") return esc(seg);
        const cls = seg.block ? "q-img" : "q-inline-img";
        return '<img class="' + cls + '" src="assets/' + esc(seg.img) + '" alt="题干配图">';
      }).join("");
    }
    return esc(ex.stem) + (ex.stem_imgs || []).map(f => '<img class="q-img" src="assets/' + esc(f) + '" alt="题干配图">').join("");
  }
  function questionBody(ex, reveal) {
    const opts = optsOf(ex);
    const matImgs = (ex.material_imgs || []).map(f => '<img class="q-img" src="assets/' + esc(f) + '" alt="材料图表">').join("");
    const optHtml = Object.keys(opts).map(letter => {
      const isAns = ex.answer.indexOf(letter) >= 0;
      const text = opts[letter] == null ? "" : String(opts[letter]);
      // 图形题里占位文本就是字母本身（A/B/C/D），只显示字母前缀避免出现 "A. A"
      const showText = text.trim() && text.trim() !== letter;
      const oi = (ex.option_imgs && ex.option_imgs[letter]) || [];
      return '<div class="q-opt' + (reveal && isAns ? " ans" : "") + '"><span class="letter">' + letter + '.</span>' +
        '<div>' + (showText ? esc(text) : '') + oi.map(f => '<img class="q-img" src="assets/' + esc(f) + '" alt="选项图">').join("") + '</div></div>';
    }).join("");
    return (ex.material ? '<div style="background:var(--bg);padding:10px 14px;border-radius:8px;margin-bottom:12px;white-space:pre-wrap">' + esc(ex.material) + matImgs + '</div>' : '') +
      '<div class="q-stem">' + stemBody(ex) + '</div><div class="q-opts">' + optHtml + '</div>';
  }
  function exampleHTML(ex) {
    const reveal = !!exReveal[ex.key];
    const pts = ex.pointIds.map(pid => D.points[pid]).filter(Boolean);
    const tips = pts.map(p => '<div class="tip"><b>' + esc(p.name) + '：</b>' + hl(p.trick, p.keys) +
      ' <button class="btn btn-sm" style="margin-left:6px" data-openpt="' + p.id + '">看考点</button></div>').join("");
    const meta = ex.src === "真题"
      ? '<span class="pill src-real">真题 · ' + ex.year + '年第' + ex.no + '题</span><span>' + esc(ex.section) + '</span>' +
        '<a class="orig-link" href="' + esc(D.meta.paperUrls[String(ex.year)] || "") + '" target="_blank" rel="noopener">原题页 ↗</a>'
      : '<span class="pill src-made">精编例题</span><span>' + esc(ex.pointName || "") + '</span>';
    return '<div class="ex-item ' + (S.stars[ex.key] ? "star" : "") + '">' +
      '<div class="ex-head">' + meta + '<span>' + esc(ex.qtype) + '</span>' +
      (ex.qtype === "多选题" ? '<span>多选，错选少选均不得分</span>' : '') +
      '<span class="sp"></span>' +
      '<button class="btn btn-sm" data-star="' + ex.key + '">' + (S.stars[ex.key] ? "★ 重点例题" : "☆ 标为重点") + '</button>' +
      '<button class="btn btn-sm" data-reveal="' + ex.key + '">' + (reveal ? "收起答案" : "显示答案与窍门") + '</button></div>' +
      questionBody(ex, reveal) +
      (reveal ? '<div class="ex-ans"><b>正确答案：' + esc(ex.answer) + '</b>' +
        (ex.src === "真题" ? '<a class="orig-link" href="' + esc(D.meta.answerUrls[String(ex.year)] || "") + '" target="_blank" rel="noopener">答案页 ↗</a>' : '') +
        (ex.explain ? '<div style="margin-top:6px"><b>解析：</b>' + esc(ex.explain) + '</div>' : '') +
        (tips ? '<div style="margin-top:6px"><b>所属考点窍门</b>' + tips + '</div>' : '') + '</div>' : '') +
      '</div>';
  }
  function filterExamples() {
    return EXALL[BOARD].filter(ex => {
      if (exFilter.cat) {
        const cat = D.modules.find(m => m.id === BOARD).children.find(c => c.id === exFilter.cat);
        if (!cat || !cat.children.some(p => ex.pointIds.indexOf(p.id) >= 0)) return false;
      }
      if (exFilter.pid && ex.pointIds.indexOf(exFilter.pid) < 0) return false;
      if (exFilter.qtype && ex.qtype !== exFilter.qtype) return false;
      if (exFilter.year && String(ex.year) !== exFilter.year) return false;
      if (exFilter.src && ex.src !== exFilter.src) return false;
      if (exFilter.star && !S.stars[ex.key]) return false;
      return true;
    });
  }
  function viewExamples() {
    const mod = D.modules.find(m => m.id === BOARD);
    const list = filterExamples();
    const shown = list.slice(0, exLimit);
    const qtypes = Array.from(new Set(EXALL[BOARD].map(e => e.qtype)));
    return '<div class="card"><h2>' + esc(BOARDS[BOARD].short) + ' · 例题（' + list.length + ' 道）</h2>' +
      '<div class="row">' +
      '<label>分类 <select id="ex-cat"><option value="">全部</option>' + mod.children.map(c => '<option value="' + c.id + '"' + (exFilter.cat === c.id ? " selected" : "") + '>' + esc(c.name) + '</option>').join("") + '</select></label>' +
      '<label>考点 <select id="ex-pid"><option value="">全部</option>' + boardPoints(BOARD).map(p => '<option value="' + p.id + '"' + (exFilter.pid === p.id ? " selected" : "") + '>' + esc(p.name) + '</option>').join("") + '</select></label>' +
      '<label>题型 <select id="ex-qtype"><option value="">全部</option>' + qtypes.map(t => '<option' + (exFilter.qtype === t ? " selected" : "") + '>' + esc(t) + '</option>').join("") + '</select></label>' +
      '<label>年份 <select id="ex-year"><option value="">全部</option>' + D.meta.years.map(y => '<option' + (String(exFilter.year) === String(y) ? " selected" : "") + '>' + y + '</option>').join("") + '</select></label>' +
      '<label>来源 <select id="ex-src"><option value="">全部</option><option value="真题"' + (exFilter.src === "真题" ? " selected" : "") + '>三年真题</option><option value="精编例题"' + (exFilter.src === "精编例题" ? " selected" : "") + '>精编例题</option></select></label>' +
      '<label><input type="checkbox" id="ex-star"' + (exFilter.star ? " checked" : "") + '> 仅看重点</label>' +
      '<span style="margin-left:auto"></span><button class="btn btn-sm" id="ex-toggle">' + (list.some(e => exReveal[e.key]) ? "全部收起" : "全部展开答案") + '</button></div>' +
      '<div class="small muted" style="margin-top:8px">默认隐藏答案，先看题自测；展开后同步显示解析与所属考点窍门。刷题请用粉笔等专用软件。</div></div>' +
      (shown.length ? shown.map(exampleHTML).join("") : '<div class="card muted">当前筛选下没有例题。</div>') +
      (list.length > shown.length ? '<button class="btn" id="ex-more" style="width:100%;margin-bottom:16px">加载更多（还剩 ' + (list.length - shown.length) + ' 道）</button>' : '');
  }

  /* ---------- 2027 预测 ---------- */
  function viewForecast(count) {
    const items = D.forecast.items.filter(f => f.board === BOARD);
    const w = examWindowInfo();
    const basis = '<div class="card"><h2>2027 年命题预测 · ' + esc(BOARDS[BOARD].short) + '（' + count + ' 个方向）</h2>' +
      '<div class="small muted" style="margin-bottom:6px">规划基准：2027 年 3 月中旬笔试（按 ' + EXAM_PLAN_DATE + ' 计），距笔试还有 ' + w.daysLeft + ' 天；时政精通窗口为 2026 年 7 月—2027 年 2 月。</div>' +
      '<div class="small muted" style="margin-bottom:6px">预测基于已核实的会议文件、新法施行时间与三年真题结构，不是押题；「高」代表有明确文件依据且命题窗口确定。</div>' +
      '<ul style="margin:6px 0 0;padding-left:20px" class="small muted">' + D.forecast.basis.map(b => '<li>' + esc(b) + '</li>').join("") + '</ul></div>';
    return basis + items.map(f => {
      const pc = f.prob === "高" ? "" : f.prob === "中" ? " prob-mid" : " prob-low";
      return '<div class="fc-card' + pc + '"><div class="row">' +
        '<span class="pill ' + (f.prob === "高" ? "lv-must" : f.prob === "中" ? "lv-high" : "lv-low") + '">确定性 · ' + esc(f.prob) + '</span>' +
        '<span class="pill">' + esc(f.form) + '</span><span class="small muted">' + f.id + '</span></div>' +
        '<div class="fc-title">' + esc(f.topic) + '</div>' +
        '<div class="fc-cell" style="background:var(--board-soft);border-color:transparent"><div class="k" style="color:var(--board)">依据</div>' + esc(f.why) + '</div>' +
        '<div class="fc-grid">' +
        '<div class="fc-cell"><div class="k">可能怎么考</div>' + esc(f.what) + '</div>' +
        '<div class="fc-cell trap"><div class="k">设错规律 / 易混点</div>' + esc(f.trick) + '</div></div>' +
        '<div class="row" style="margin-top:10px"><span class="small muted">关联考点：</span>' +
        f.points.map(pid => D.points[pid] ? '<button class="btn btn-sm" data-openpt="' + pid + '">' + esc(D.points[pid].name) + '</button>' : '').join("") +
        '<span style="margin-left:auto"></span><a class="small" href="' + esc(f.source) + '" target="_blank" rel="noopener">核对来源 ↗</a></div></div>';
    }).join("");
  }

  /* ---------- 时政速记 ---------- */
  function examPlanPanel() {
    const w = examWindowInfo();
    const phases = [
      { key: "base", period: "现在 — 2026 年底", title: "打基础 + 跟热点", items: ["系统梳理二十大、二十届三中全会、「十五五」规划等长效主题", "持续追踪 2026 年广东时政，特别是省委全会、高质量发展大会等"] },
      { key: "core", period: "2027 年 1 月 — 2 月", title: "核心收口（最关键）", items: ["重点攻克 2027 年广东省政府工作报告、2027 年高质量发展大会、2026 年 12 月省委全会", "把「百千万工程」「大湾区」「制造业当家」最新年度表述整理成专题"] },
      { key: "review", period: "2027 年 2 月底 — 考前", title: "复盘与保温", items: ["不再铺开新内容，反复过易混表述对比表和核心时政专题", "每天少量回顾，保持记忆热度"] }
    ];
    const counts = {};
    D.news.forEach(n => { const k = newsWindowOf(n).key; counts[k] = (counts[k] || 0) + 1; });
    const orderOf = { base: 0, core: 1, review: 2 };
    const curOrder = orderOf[w.phase.key];
    const phasesHtml = phases.map(ph => {
      const cls = ph.key === w.phase.key ? " active" : (curOrder !== undefined && curOrder > orderOf[ph.key] ? " done" : "");
      return '<div class="ex-phase' + cls + '"><div class="ep-head">' +
        (ph.key === w.phase.key ? '<span class="ep-badge">当前阶段</span>' : '') +
        '<span class="ep-period">' + esc(ph.period) + '</span></div>' +
        '<div class="ep-title">' + esc(ph.title) + '</div>' +
        '<ul>' + ph.items.map(x => '<li>' + esc(x) + '</li>').join("") + '</ul></div>';
    }).join("");
    return '<div class="card exam-panel">' +
      '<div class="exam-head"><div><div class="exam-kicker">2027 备考规划</div><h2>时政复习窗口</h2>' +
      '<div class="small muted">以 2027 年 3 月中旬笔试为规划基准，向前回溯 12 个月划定核心考察区间。</div></div>' +
      '<div class="exam-count"><b>' + w.daysLeft + '</b><span>天后规划笔试<br><em>' + EXAM_PLAN_DATE + ' 基准</em></span></div></div>' +
      '<div class="exam-now"><span class="pill acc">当前阶段</span><b>' + esc(w.phase.title) + '</b><span class="small muted">' + esc(w.hint) + '</span></div>' +
      '<div class="exam-timeline">' +
      '<div class="small muted" style="margin-bottom:6px">核心出题区间：2026 年 3 月 — 2027 年 2 月（笔试前 12 个月）</div>' +
      '<div class="et-bar">' +
      '<div class="et-seg base" style="flex:122"><span>熟悉区 2026.03—06</span></div>' +
      '<div class="et-seg core" style="flex:243"><span>精通区 2026.07—2027.02</span></div>' +
      '<div class="et-seg sprint" style="flex:14"><span>考前</span></div>' +
      '<div class="et-marker" style="left:' + w.pct.toFixed(1) + '%"><i></i><em>今天</em></div>' +
      '</div>' +
      '<div class="et-scale"><span>2026.03</span><span>2026.07</span><span>2027.01</span><span>2027.03 笔试</span></div>' +
      '</div>' +
      '<div class="exam-windows">' +
      '<div class="ew ew-core"><div class="ew-t"><b>必须精通 · 2026.07 — 2027.02</b><span>考前 6—8 个月</span></div>' +
      '<div class="small">命题最密集的黄金窗口，需要精确掌握核心表述、政策定位和关键数据：2026 年 12 月省委十三届十次全会「六个加力」、2027 年广东省政府工作报告、2027 年广东省高质量发展大会、「百千万工程」「五年显著变化」、粤港澳大湾区重大平台。</div></div>' +
      '<div class="ew ew-base"><div class="ew-t"><b>需要熟悉 · 2026.03 — 2026.06</b><span>考前 7—12 个月</span></div>' +
      '<div class="small">构成时政基础盘，确保没有知识盲区即可：2026 年全国两会（政府工作报告）核心精神、2026 年上半年广东省内重要会议和政策发布，不必像核心区那样字斟句酌。</div></div>' +
      '</div>' +
      '<div class="exam-long"><b>贯穿全年的政治底色：</b>党的二十大及二十届历次全会精神（重点二十届三中全会全面深化改革部署）、「十五五」规划建议和纲要、新质生产力、高质量发展、中国式现代化等长效主题，不会因具体月份而淡化。</div>' +
      '<div class="exam-phases">' + phasesHtml + '</div>' +
      '<div class="small muted exam-foot">当前时政库：精通窗口 ' + (counts.core || 0) + ' 条 · 熟悉窗口 ' + (counts.base || 0) + ' 条。2027 年 1—2 月省两会、高质量发展大会等发布后，及时录入「每日时政」并重点整理。</div>' +
      '</div>';
  }
  function viewNews() {
    const list = D.news.filter(n => newsScope === "all" || n.scope === newsScope);
    const card = (n, isToday) => {
      const wn = newsWindowOf(n);
      return '<div class="news-item ' + (isToday ? "today" : "") + ' ' + (S.newsRead[n.id] ? "read" : "") + '">' +
        '<div class="news-head"><span class="date">' + n.date + '</span><span class="pill ' + (n.scope === "广东" ? "acc" : "") + '">' + n.scope + '</span>' +
        '<span class="pill win-' + wn.key + '">' + esc(wn.label) + '</span>' +
        '<span class="pill">' + esc(n.title) + '</span>' + (S.newsRead[n.id] ? '<span class="pill ok">已读</span>' : '') + '</div>' +
        '<ul>' + n.points.map(p => '<li>' + esc(p) + '</li>').join("") + '</ul>' +
        '<div class="news-trick"><b>命题陷阱 / 记忆点：</b>' + esc(n.trick) + '</div>' +
        '<div class="row" style="margin-top:10px">' +
        '<button class="btn btn-sm ' + (S.newsRead[n.id] ? "" : "btn-primary") + '" data-read="' + n.id + '">' + (S.newsRead[n.id] ? "取消已读" : "标记已读") + '</button>' +
        '<a class="small" href="' + esc(n.url) + '" target="_blank" rel="noopener">来源：' + esc(n.source) + '</a></div></div>';
    };
    return examPlanPanel() + '<div class="card"><h2>公基 · 时政速记</h2><div class="row">' +
      '<span class="small muted">按日期归档，重点标注设错规律；点来源可联网核对原文。</span><span style="margin-left:auto"></span>' +
      '<select id="news-scope"><option value="all">全部（' + D.news.length + '）</option><option value="广东"' + (newsScope === "广东" ? " selected" : "") + '>仅广东</option><option value="中央"' + (newsScope === "中央" ? " selected" : "") + '>仅中央</option></select></div></div>' +
      '<h3 style="margin:0 0 8px">最新 3 条</h3>' + list.slice(0, 3).map(n => card(n, true)).join("") +
      '<h3 style="margin:18px 0 8px">往期归档</h3>' + list.slice(3).map(n => card(n, false)).join("");
  }

  /* ---------- 事件绑定 ---------- */
  function bindPtEx() {
    const box = document.getElementById("pt-ex");
    if (!box) return;
    const ex = EXALL[BOARD].find(e => e.key === box.dataset.ex);
    if (!ex) return;
    box.querySelectorAll("[data-openpt]").forEach(b => b.onclick = () => openPoint(b.dataset.openpt));
    const rv = box.querySelector("[data-reveal]");
    if (rv) rv.onclick = () => { exReveal[ex.key] = !exReveal[ex.key]; box.innerHTML = exampleHTML(ex); bindPtEx(); };
    const st = box.querySelector("[data-star]");
    if (st) st.onclick = () => {
      S.stars[ex.key] = !S.stars[ex.key];
      if (!S.stars[ex.key]) delete S.stars[ex.key];
      save();
      // 保持当前展开状态，只刷新例题内容与题号按钮上的 ★
      box.innerHTML = exampleHTML(ex);
      bindPtEx();
      const btn = document.querySelector('#main [data-ex="' + ex.key + '"]');
      if (btn) btn.textContent = exButtonLabel(ex);
      renderBoards();
    };
  }
  function bindView() {
    if (VIEW === "daily") {
      document.querySelectorAll("#main [data-daily-check]").forEach(el => el.onclick = () => {
        const date = dailyPlan ? dailyPlan.date : dateKey();
        if (!S.dailyDone[date]) S.dailyDone[date] = {};
        const id = el.dataset.dailyCheck;
        if (S.dailyDone[date][id]) delete S.dailyDone[date][id];
        else S.dailyDone[date][id] = true;
        save();
        rerender();
      });
      document.querySelectorAll("#main [data-daily-open]").forEach(el => el.onclick = () => openPoint(el.dataset.dailyOpen));
      const retry = document.getElementById("daily-retry");
      if (retry) retry.onclick = () => { dailyError = ""; dailyPlan = null; render(); loadDailyPlan(); };
      const toMind = document.getElementById("daily-to-mind");
      if (toMind) toMind.onclick = () => { VIEW = "mind"; render(); window.scrollTo(0, 0); };
      const toNews = document.getElementById("daily-to-news");
      if (toNews) toNews.onclick = () => { BOARD = "gj"; VIEW = "news"; render(); window.scrollTo(0, 0); };
      if (progressReady && !dailyLoading && !dailyError && (!dailyPlan || dailyPlan.date !== dateKey())) loadDailyPlan();
    }
    if (VIEW === "mind") {
      document.getElementById("mind-filter").value = mindFilter;
      document.getElementById("mind-filter").onchange = e => { mindFilter = e.target.value; rerender(); };
      document.getElementById("mind-toggle-all").onclick = () => {
        const mod = D.modules.find(m => m.id === BOARD);
        const allExpanded = mod.children.every(c => mindOpen[c.id] !== false);
        mod.children.forEach(c => {
          if (allExpanded) mindOpen[c.id] = false;
          else delete mindOpen[c.id];
        });
        rerender();
      };
      document.getElementById("mind-continue").onclick = () => openPoint(curPoint);
      document.getElementById("progress-export").onclick = exportProgress;
      const fileInput = document.getElementById("progress-file");
      document.getElementById("progress-import").onclick = () => fileInput.click();
      fileInput.onchange = e => {
        const f = e.target.files && e.target.files[0];
        if (f) importProgressFile(f);
        e.target.value = "";
      };
      document.getElementById("progress-reset").onclick = () => {
        if (!confirm("确定清空全部学习进度吗？此操作不可撤销，建议先导出备份。")) return;
        S = normalize(null);
        save();
        render();
      };
      document.querySelectorAll("#main [data-point]").forEach(el => el.onclick = () => openPoint(el.dataset.point));
      document.querySelectorAll("#main [data-toggle]").forEach(el => el.onclick = () => {
        const id = el.dataset.toggle;
        if (mindOpen[id] !== false) mindOpen[id] = false; else delete mindOpen[id];
        rerender();
      });
      document.querySelectorAll("#main [data-cat]").forEach(el => el.onclick = () => {
        const id = el.dataset.cat;
        if (mindOpen[id] !== false) mindOpen[id] = false; else delete mindOpen[id];
        rerender();
      });
      document.querySelectorAll("#main [data-jumpcat]").forEach(el => el.onclick = () => {
        const cid = el.dataset.jumpcat;
        const treeEl = document.getElementById("mindcat-" + cid);
        const svg = document.querySelector(".mind-svg");
        if (treeEl && (!svg || window.getComputedStyle(svg).display === "none")) {
          treeEl.scrollIntoView({ behavior: "smooth", block: "start" });
          return;
        }
        if (!svg || !mindLayout || !mindLayout.cats[cid]) return;
        const rect = svg.getBoundingClientRect();
        const scale = rect.height / mindLayout.height;
        const targetY = window.scrollY + rect.top + mindLayout.cats[cid].y * scale - 150;
        window.scrollTo({ top: Math.max(0, targetY), behavior: "smooth" });
      });
    }
    if (VIEW === "points") {
      const pt = D.points[curPoint];
      const search = document.getElementById("pt-search");
      search.oninput = e => { ptSearch = e.target.value; rerender(); };
      const clear = document.getElementById("pt-clear");
      if (clear) clear.onclick = () => { ptSearch = ""; rerender(); document.getElementById("pt-search").focus(); };
      document.getElementById("pt-basis").onclick = () => { ptBasisOnly = !ptBasisOnly; rerender(); };
      document.getElementById("pt-level").onchange = e => { ptLevel = e.target.value; rerender(); };
      document.querySelectorAll("#main [data-pid]").forEach(el => el.onclick = () => { curPoint = el.dataset.pid; rerender(); });
      document.querySelectorAll("#main [data-mark]").forEach(el => el.onclick = () => {
        const v = el.dataset.mark;
        S.pointState[pt.id] = pstate(pt.id) === v ? "" : v;
        if (!S.pointState[pt.id]) delete S.pointState[pt.id];
        save(); rerender();
      });
      document.querySelectorAll("#main [data-ex]").forEach(el => el.onclick = () => {
        exReveal = {};
        const box = document.getElementById("pt-ex");
        box.dataset.ex = el.dataset.ex;
        const ex = EXALL[BOARD].find(e => e.key === el.dataset.ex);
        if (ex) box.innerHTML = exampleHTML(ex);
        bindPtEx();
      });
      const more = document.getElementById("pt-more");
      if (more) more.onclick = () => {
        exFilter = { cat: "", pid: pt.id, qtype: "", year: "", src: "", star: false };
        exLimit = 12; VIEW = "examples"; render(); window.scrollTo(0, 0);
      };
      const mindToggle = document.getElementById("ptmind-toggle");
      if (mindToggle) mindToggle.onclick = () => { ptMindOpen = !ptMindOpen; rerender(); };
      document.querySelectorAll("#main [data-mmbranch]").forEach(el => el.onclick = () => {
        const k = pt.id + "|" + el.dataset.mmbranch;
        ptMindCollapsed[k] = !ptMindCollapsed[k];
        rerender();
      });
      document.querySelectorAll("#main [data-mmjump]").forEach(el => el.onclick = () => jumpToAnchor(el.dataset.mmjump));
      const prevBtn = document.getElementById("pt-prev");
      const nextBtn = document.getElementById("pt-next");
      if (prevBtn) prevBtn.onclick = () => goPoint(-1);
      if (nextBtn) nextBtn.onclick = () => goPoint(1);
    }
    if (VIEW === "examples") {
      const upd = (k, v) => { exFilter[k] = v; exLimit = 12; rerender(); };
      document.getElementById("ex-cat").onchange = e => { exFilter.pid = ""; upd("cat", e.target.value); };
      document.getElementById("ex-pid").onchange = e => upd("pid", e.target.value);
      document.getElementById("ex-qtype").onchange = e => upd("qtype", e.target.value);
      document.getElementById("ex-year").onchange = e => {
        if (e.target.value) exFilter.src = "";
        upd("year", e.target.value);
      };
      document.getElementById("ex-src").onchange = e => {
        const v = e.target.value;
        if (v === "精编例题") exFilter.year = "";
        upd("src", v);
      };
      document.getElementById("ex-star").onchange = e => upd("star", e.target.checked);
      document.getElementById("ex-toggle").onclick = () => {
        const list = filterExamples();
        const anyOpen = list.some(e => exReveal[e.key]);
        list.forEach(e => { if (anyOpen) delete exReveal[e.key]; else exReveal[e.key] = true; });
        rerender();
      };
      const more = document.getElementById("ex-more");
      if (more) more.onclick = () => { exLimit += 12; rerender(); };
      document.querySelectorAll("#main [data-reveal]").forEach(el => el.onclick = () => { exReveal[el.dataset.reveal] = !exReveal[el.dataset.reveal]; rerender(); });
      document.querySelectorAll("#main [data-star]").forEach(el => el.onclick = () => {
        S.stars[el.dataset.star] = !S.stars[el.dataset.star];
        if (!S.stars[el.dataset.star]) delete S.stars[el.dataset.star];
        save(); rerender();
      });
      document.querySelectorAll("#main [data-openpt]").forEach(el => el.onclick = () => openPoint(el.dataset.openpt));
    }
    if (VIEW === "forecast") {
      document.querySelectorAll("#main [data-openpt]").forEach(el => el.onclick = () => openPoint(el.dataset.openpt));
    }
    if (VIEW === "news") {
      document.getElementById("news-scope").onchange = e => { newsScope = e.target.value; rerender(); };
      document.querySelectorAll("#main [data-read]").forEach(el => el.onclick = () => {
        const id = el.dataset.read;
        if (S.newsRead[id]) delete S.newsRead[id]; else S.newsRead[id] = true;
        save(); rerender();
      });
    }
  }

  document.addEventListener("keydown", e => {
    if (VIEW !== "points" || e.altKey || e.ctrlKey || e.metaKey) return;
    const tag = (document.activeElement && document.activeElement.tagName) || "";
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
    if (e.key === "ArrowLeft") { goPoint(-1); e.preventDefault(); }
    else if (e.key === "ArrowRight") { goPoint(1); e.preventDefault(); }
  });

  render();
  syncProgress().then(res => {
    if (res && res.adopted) render();
    progressReady = true;
    if (VIEW === "daily") loadDailyPlan(!!(res && res.changed));
  }).catch(() => {
    progressReady = true;
    if (VIEW === "daily") loadDailyPlan(false);
  });
})();
