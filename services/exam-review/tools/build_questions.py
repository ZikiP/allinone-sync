import json
import os
import re
import html as htmlmod
import urllib.request

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(BASE, "tools", "raw")
SRC = os.path.join(BASE, "src")
ASSETS = os.path.join(BASE, "assets")
os.makedirs(ASSETS, exist_ok=True)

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


def split_stem_parts(stem_html):
    """把题干拆成文字与图片片段，保留行内公式图（flag="tex"）的位置。"""
    parts = []
    idx = 0
    paragraphs = re.findall(r"<p[^>]*>(.*?)</p>", stem_html, re.S) or [stem_html]
    for i, inner in enumerate(paragraphs):
        if i and parts:
            parts.append("\n")
        for token in re.split(r"(<img[^>]+>)", inner):
            if not token:
                continue
            if re.match(r"<img\b", token):
                item = {"img": idx}
                if 'flag="tex"' not in token:
                    item["block"] = True
                parts.append(item)
                idx += 1
            else:
                text = clean(token)
                if text:
                    parts.append(text)
    return parts if idx else None


def qtype_of(no, section, stem):
    if section == "公基":
        return "判断题" if no <= 20 else "多选题"
    if section == "言语":
        return "选词填空" if no <= 40 else "阅读理解"
    if section == "数量":
        return "数字推理" if no <= 55 else "数学运算"
    if section == "判断":
        if no <= 75:
            return "立体图形" if re.search(r"立体|正方体|立方体|展开图|视图|截面|拼接|组合", stem) else "平面图形"
        if no <= 80:
            return "类比推理"
        return "逻辑判断"
    return "资料分析"


def parse_answer(year):
    s = open(os.path.join(RAW, f"answer_{year}.html"), encoding="utf-8").read()
    return {int(m.group(1)): m.group(2) for m in re.finditer(r"(\d+)\s*[、．.]\s*([A-D]{1,4})", s) if 1 <= int(m.group(1)) <= 100}


def parse_year(year):
    src = open(os.path.join(RAW, f"paper_{year}.html"), encoding="utf-8").read()
    start = src.find('<div id="printcontent"')
    end = src.find("</footer>", start)
    body = src[start:end if end > 0 else len(src)]
    rows = list(re.finditer(r'<div class="row">', body))
    answers = parse_answer(year)
    section = ""
    material = ""
    material_imgs = []
    material_idx = 0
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
        if '<div class="col-xs-12 sub2title">' in chunk:
            material = clean(chunk)
            material_imgs = re.findall(r'<img[^>]+src="([^"]+)"', chunk)
            material_idx += 1
            continue
        qm = re.search(r'<div class="col-xs-1 left">(\d+)</div><div class="col-xs-11 right">(.*)', chunk, re.S)
        if not qm:
            continue
        no = int(qm.group(1))
        content = qm.group(2)
        ps = re.findall(r"<p[^>]*>(.*?)</p>", content, re.S)
        stem_html = "".join(ps)
        stem = clean(stem_html)
        stem_parts = split_stem_parts(stem_html)
        options = {}
        option_imgs = {}
        for om in re.finditer(r'<div class="col-xs-(?:3|6|12)">([A-D][、．.].*?)</div>', content, re.S):
            opt = om.group(1)
            letter = opt[0]
            options[letter] = clean(opt[1:].lstrip("、．. "))
            imgs = re.findall(r'<img[^>]+src="([^"]+)"', opt)
            if imgs:
                option_imgs[letter] = imgs
        stem_imgs = re.findall(r'<img[^>]+src="([^"]+)"', stem_html)
        questions.append({
            "year": int(year),
            "no": no,
            "section": section,
            "qtype": qtype_of(no, section, stem),
            "stem": stem,
            "options": options,
            "answer": answers.get(no, ""),
            "material": material if section == "资料" else "",
            "material_idx": material_idx if section == "资料" else 0,
            "stem_imgs": stem_imgs,
            "stem_parts": stem_parts,
            "option_imgs": option_imgs,
            "material_imgs": material_imgs if section == "资料" else [],
            "tags": [],
        })
    return questions


def download(url, local):
    if os.path.exists(local):
        return True
    if url.startswith("//"):
        url = "https:" + url
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = resp.read()
        ext = ".png" if data[:4] == b"\x89PNG" else (".jpg" if data[:2] == b"\xff\xd8" else (".gif" if data[:3] == b"GIF" else ".img"))
        with open(local + ext, "wb") as f:
            f.write(data)
        return local + ext
    except Exception as e:
        print("IMG FAIL", url, e)
        return False


all_q = []
for y in ("2024", "2025", "2026"):
    qs = parse_year(y)
    print(y, len(qs), "ans", sum(1 for q in qs if q["answer"]), "opt4", sum(1 for q in qs if len(q["options"]) == 4))
    all_q.extend(qs)

cache = {}
for q in all_q:
    key = f'{q["year"]}_{q["no"]}'
    for field in ("stem_imgs", "option_imgs", "material_imgs"):
        urls = q[field]
        if not urls:
            continue
        if isinstance(urls, dict):
            new = {}
            for letter, lst in urls.items():
                arr = []
                for i, u in enumerate(lst):
                    if u not in cache:
                        cache[u] = download(u, os.path.join(ASSETS, f"{key}_{field}_{letter}_{i}"))
                    if cache[u]:
                        arr.append(os.path.basename(cache[u]))
                new[letter] = arr
            q[field] = new
        else:
            arr = []
            for i, u in enumerate(urls):
                if u not in cache:
                    cache[u] = download(u, os.path.join(ASSETS, f"{key}_{field}_{i}"))
                if cache[u]:
                    arr.append(os.path.basename(cache[u]))
            q[field] = arr

# 把题干片段里的图片序号替换为下载后的本地文件名
for q in all_q:
    parts = q.get("stem_parts")
    if not parts:
        q.pop("stem_parts", None)
        continue
    out = []
    for seg in parts:
        if isinstance(seg, str):
            out.append(seg)
        elif seg["img"] < len(q["stem_imgs"]):
            item = {"img": q["stem_imgs"][seg["img"]]}
            if seg.get("block"):
                item["block"] = True
            out.append(item)
    q["stem_parts"] = out or None
    if not q["stem_parts"]:
        q.pop("stem_parts", None)

# 图推题大图同时含题干与ABCD选项；资料分析材料可为纯文字
for q in all_q:
    q["needs_image"] = bool(
        ("图形" in q["qtype"] and not q["stem_imgs"])
        or (q["qtype"] == "资料分析" and not q["material"])
    )

with open(os.path.join(SRC, "questions.json"), "w", encoding="utf-8") as f:
    json.dump(all_q, f, ensure_ascii=False, indent=1)
print("TOTAL", len(all_q), "IMAGES", len(cache), "OK", sum(1 for v in cache.values() if v),
      "NEEDS_IMAGE", sum(1 for q in all_q if q["needs_image"]))
