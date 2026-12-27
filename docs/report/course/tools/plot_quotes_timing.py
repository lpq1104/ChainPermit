"""由 check_evidence.py --figures 调用，使用 Pillow 和微软雅黑。"""

import csv
import html
import math
import statistics
from functools import lru_cache

from PIL import Image, ImageDraw, ImageFont


def draw(data_source, folder):
    image = pen = svg = None

    def savecsv(name, rows):
        with (folder / (name + ".csv")).open("w", encoding="utf-8-sig", newline="") as f:
            out = csv.DictWriter(f, fieldnames=rows[0].keys())
            out.writeheader()
            out.writerows(rows)

    ink = "#142E46"
    mute = "#455E72"
    line = "#CCD8E1"
    blue = "#225C96"
    teal = "#007168"
    rust = "#994A22"
    S = 2

    @lru_cache(None)
    def font(size, b):
        return ImageFont.truetype("C:/Windows/Fonts/msyh" + ("bd" if b else "") + ".ttc", size * S)

    def start(height):
        nonlocal image, pen, svg
        image = Image.new("RGB", (1200 * S, height * S), "white")
        pen = ImageDraw.Draw(image)
        svg = [
            f'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="{height}" viewBox="0 0 1200 {height}"><rect width="100%" height="100%" fill="white"/>'
        ]

    def txt(x, y, text, size=24, fill=ink, b=False, a="start"):
        f = font(size, b)
        w = pen.textlength(str(text), font=f) / S
        left = x - w * {"start": 0, "middle": 0.5, "end": 1}[a]
        assert left >= 0 and left + w <= 1200, (left, text, w)
        pen.text(
            (round(x * S), y * S),
            str(text),
            font=f,
            fill=fill,
            anchor={"start": "ls", "middle": "ms", "end": "rs"}[a],
        )
        svg.append(
            f'<text x="{x}" y="{y}" fill="{fill}" font-weight="{700 if b else 400}" font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif" text-anchor="{a}" font-size="{size}">{html.escape(str(text))}</text>'
        )

    def seg(x1, y1, x2, y2, c=line, t=1):
        pen.line((x1 * S, y1 * S, x2 * S, y2 * S), fill=c, width=t * S)
        svg.append(f'<path d="M{x1},{y1} L{x2},{y2}" stroke="{c}" stroke-width="{t}"/>')

    def dot(x, y, c, r=5):
        pen.ellipse(((x - r) * S, (y - r) * S, (x + r) * S, (y + r) * S), fill=c)
        svg.append(f'<circle cx="{x}" cy="{y}" r="{r}" fill="{c}"/>')

    def write(name):
        (folder / (name + ".svg")).write_text("\n".join(svg + ["</svg>"]), encoding="utf-8")
        image.save(folder / (name + ".png"), dpi=(360, 360))

    quotes = [q for q in data_source["quotes"] if q["loop"] == 2]
    savecsv("fig01", quotes)
    start(526)
    txt(24, 49, "为什么订单比模型推荐的报价贵 100 元？", 36, ink, True)
    txt(
        24,
        96,
        "第二轮询价   /   有线键盘 10 把，预算 2,000 元。三家均承诺 3 天交货、保修 12 个月。",
        24,
        mute,
    )

    def sx(v):
        return 185 + v * 0.246

    for v in range(0, 2501, 500):
        x = sx(v)
        seg(x, 172, x, 380, teal if v == 2000 else line, 2 if v == 2000 else 1)
        txt(x, 415, f"{v:,}", 22, teal if v == 2000 else mute, v == 2000, "middle")
    txt(sx(2000), 155, "预算上限", 21, teal, True, "middle")
    txt(24, 415, "总价（元）", 22, mute)
    for j, (q, c, status) in enumerate(
        zip(quotes, [blue, teal, rust], ["模型推荐", "主管改选，建单", "超预算，已排除"])
    ):
        y = 206 + j * 72
        v = int(q["yuan"])
        txt(24, y + 9, "供应商 " + q["supplier"][-2:], 25, ink, True)
        seg(sx(0), y, sx(v), y, c, 8)
        dot(sx(v), y, c, 10)
        txt(920, y + 9, f"{v:,}", 27, c, True, "end")
        txt(965, y + 9, status, 24, c, True)
    seg(24, 449, 1174, 449)
    txt(24, 493, "脚本用主管账号改选以验证 02 席位。建单占用 1,900 元，供应商随后确认接单。", 24, ink)
    write("fig01")

    perf = data_source["latency"]
    check = data_source["timing"]
    savecsv("fig08", perf)
    start(583)
    txt(24, 49, "两种后端的消费建单耗时分布", 36, ink, True)
    txt(
        24,
        94,
        "每点代表一次 HTTP 请求，计至收到确定成功结果。两组各 30 次，另各剔除 3 次预热。",
        23,
        mute,
    )
    lo, hi = 160, 866

    def xf(m):
        return lo + (hi - lo) * math.log10(m / 5) / math.log10(1000)

    for v in [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000]:
        x = xf(v)
        seg(x, 165, x, 413)
        txt(x, 449, f"{v:,}", 20, mute, False, "middle")
    txt(997, 150, "中位数", 22, ink, True, "end")
    txt(1163, 150, "P95", 22, ink, True, "end")
    for idx, (key, title, color) in enumerate([("sqlite", "SQLite", blue), ("fabric", "Fabric", teal)]):
        a = sorted(r[key + "HttpMs"] for r in perf if not r["warmup"])
        assert len(a) == 30
        med = statistics.median(a)
        p95 = a[math.ceil(0.95 * len(a)) - 1]
        assert abs(check[key]["median"] - med) < 1e-6 and abs(check[key]["p95"] - p95) < 1e-6
        y = [199, 318][idx]
        txt(24, y + 9, title, 28, color, True)
        coords = []
        for v in a:
            x = xf(v)
            for k in range(60):
                yy = y + ((k + 1) // 2) * (1 if k % 2 else -1) * 8.5
                if all(math.hypot(x - u, yy - w) >= 8.45 for u, w in coords):
                    break
            assert 161 <= yy <= 409
            coords.append((x, yy))
            dot(x, yy, color, 3.65)
        print(title, med, p95, min(w for u, w in coords), max(w for u, w in coords))
        txt(997, y + 9, f"{med:,.2f}", 24, color, True, "end")
        txt(1163, y + 9, f"{p95:,.2f}", 24, color, True, "end")
    txt(512, 488, "消费建单耗时（毫秒，对数刻度）", 22, mute, False, "middle")
    seg(24, 511, 1174, 511)
    txt(24, 554, "SQLite 使用最小 HTTP 接口。Fabric 路径还包含业务校验、网关调用和分布式提交。", 23, ink)
    write("fig08")
