import json
import os
import re
import html as htmlmod

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(BASE, "tools", "raw")
OUT = os.path.join(BASE, "src", "questions_papers.json")

SECTION = {
    "一、常识应用": "公基",
    "二、言语表达与理解": "言语",
    "三、数量关系": "数量",
    "四、判断推理": "判断",
    "五、资料分析": "资料",
}


def clean(text):
    text = re.sub(r"<br\s*/?>", "\n", text)
    text = re.sub(r"<[^>]+>", "", text)
    text = htmlmod.unescape(text)
    return re.sub(r"[ \t\r\f\v]+", " ", text).strip()


def parse_year(year):
    src = open(os.path.join(RAW, f"paper_{year}.html"), encoding="utf-8").read()
    start = src.find('<div id="printcontent"')
    end = src.find("</footer>", start)
    body = src[start:end if end > 0 else len(src)]
    rows = list(re.finditer(r'<div class="row">', body))
    section = ""
    questions = []
    for idx, m in enumerate(rows):
        chunk = body[m.end(): rows[idx + 1].start() if idx + 1 < len(rows) else len(body)]
        sub = re.search(r'<div class="col-xs-12 subtitle">(.*?)</div>', chunk, re.S)
        if sub:
            title = clean(sub.group(1))
            for k, v in SECTION.items():
                if title.startswith(k):
                    section = v
                    break
            continue
        qm = re.search(r'<div class="col-xs-1 left">(\d+)</div><div class="col-xs-11 right">(.*)', chunk, re.S)
        if not qm:
            continue
        num = int(qm.group(1))
        content = qm.group(2)
        pm = re.search(r"<p>(.*?)</p>", content, re.S)
        stem = clean(pm.group(1)) if pm else ""
        stem_html = pm.group(1).strip() if pm else ""
        options = {}
        for om in re.finditer(r'<div class="col-xs-(?:6|12)">([A-D][、．.].*?)</div>', content, re.S):
            opt = om.group(1)
            letter = opt[0]
            options[letter] = clean(opt[1:].lstrip("、．. "))
        imgs = re.findall(r'<img[^>]+src="([^"]+)"', content)
        questions.append({
            "year": int(year),
            "no": num,
            "section": section,
            "stem": stem,
            "stem_html": stem_html,
            "options": options,
            "images": imgs,
        })
    return questions


all_q = []
for y in ("2024", "2025", "2026"):
    qs = parse_year(y)
    from collections import Counter
    print(y, len(qs), dict(Counter(q["section"] for q in qs)), "nos", min(q["no"] for q in qs), max(q["no"] for q in qs))
    all_q.extend(qs)

with open(OUT, "w", encoding="utf-8") as f:
    json.dump(all_q, f, ensure_ascii=False, indent=1)
print("TOTAL", len(all_q), OUT)
