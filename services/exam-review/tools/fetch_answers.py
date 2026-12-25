import os
import re
import urllib.request
import json

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(BASE, "tools", "raw")
IDS = {"2024": "1720413491970", "2025": "1743902345520", "2026": "1781431536978"}

for year, pid in IDS.items():
    url = f"https://gwy.gkzhenti.cn/answer/{pid}"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        html = resp.read().decode("utf-8", errors="replace")
    out = os.path.join(RAW, f"answer_{year}.html")
    with open(out, "w", encoding="utf-8") as f:
        f.write(html)
    ans = {}
    for m in re.finditer(r"(\d+)\s*[、．.]\s*([A-D]{1,4})", html):
        n = int(m.group(1))
        if 1 <= n <= 100:
            ans[n] = m.group(2)
    print(year, "parsed", len(ans), "missing", [i for i in range(1, 101) if i not in ans])
