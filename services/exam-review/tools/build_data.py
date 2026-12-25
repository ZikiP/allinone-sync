import json
import os

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(BASE, "src")

questions = json.load(open(os.path.join(SRC, "questions.json"), encoding="utf-8"))
gj = json.load(open(os.path.join(SRC, "points_gj.json"), encoding="utf-8"))
zc = json.load(open(os.path.join(SRC, "points_zc.json"), encoding="utf-8"))
news = json.load(open(os.path.join(SRC, "news.json"), encoding="utf-8"))
forecast = json.load(open(os.path.join(SRC, "forecast.json"), encoding="utf-8"))

point_map = {}
for module in (gj, zc):
    for cat in module["children"]:
        for pt in cat["children"]:
            point_map[pt["id"]] = pt

q_map = {f'{q["year"]}-{q["no"]}': q for q in questions}
for pid, pt in point_map.items():
    pt["moduleId"] = gj["id"] if pid in {p["id"] for c in gj["children"] for p in c["children"]} else zc["id"]
    pt["categoryName"] = next(c["name"] for m in (gj, zc) for c in m["children"] if any(p["id"] == pid for p in c["children"]))
    for ref in pt["refs"]:
        if ref in q_map:
            q_map[ref].setdefault("pointIds", []).append(pid)

# 校验
uncovered = [f'{q["year"]}-{q["no"]}' for q in questions if not q.get("pointIds")]
if uncovered:
    raise SystemExit("UNCOVERED QUESTIONS: " + ", ".join(uncovered))
bad_refs = [ref for ref in q_map if False]
for pid, pt in point_map.items():
    for ref in pt["refs"]:
        if ref not in q_map:
            bad_refs.append(f"{pid}:{ref}")
if bad_refs:
    raise SystemExit("BAD REFS: " + ", ".join(bad_refs))

data = {
    "meta": {
        "title": "广东事业编统考 · 知识点学习与复习",
        "exam": "《基本能力测试》",
        "duration": 90,
        "totalQuestions": 100,
        "years": [2024, 2025, 2026],
        "paperUrls": {
            "2024": "https://gwy.gkzhenti.cn/paper/1720413491970",
            "2025": "https://gwy.gkzhenti.cn/paper/1743902345520",
            "2026": "https://gwy.gkzhenti.cn/paper/1781431536978"
        },
        "answerUrls": {
            "2024": "https://gwy.gkzhenti.cn/answer/1720413491970",
            "2025": "https://gwy.gkzhenti.cn/answer/1743902345520",
            "2026": "https://gwy.gkzhenti.cn/answer/1781431536978"
        },
        "built": "2026-12-24",
        "notice": "2027年全省集中招聘公告尚未发布；参考往年1月下旬公告、3月笔试。当前卷面结构按2021-2026年稳定规律：公基30（判断20+多选10）+ 职测70（言语20+数量15+判断25+资料10）。"
    },
    "modules": [gj, zc],
    "points": point_map,
    "questions": questions,
    "news": sorted(news, key=lambda x: x["date"], reverse=True),
    "forecast": forecast,
}

out = os.path.join(BASE, "js", "data.js")
with open(out, "w", encoding="utf-8") as f:
    f.write("window.STUDY_DATA = ")
    json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    f.write(";\n")
print("BUILT", out, os.path.getsize(out), "bytes")
print("points", len(point_map), "questions", len(questions), "news", len(news))
