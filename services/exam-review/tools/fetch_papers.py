import os
import urllib.request

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(BASE, "tools", "raw")
PAPERS = {
    "2024": "https://gwy.gkzhenti.cn/paper/1720413491970",
    "2025": "https://gwy.gkzhenti.cn/paper/1743902345520",
    "2026": "https://gwy.gkzhenti.cn/paper/1781431536978",
}

for year, url in PAPERS.items():
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        html = resp.read().decode("utf-8", errors="replace")
    out = os.path.join(RAW, f"paper_{year}.html")
    with open(out, "w", encoding="utf-8") as f:
        f.write(html)
    print(year, len(html), out)
