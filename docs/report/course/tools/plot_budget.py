"""由 check_evidence.py --figures 调用，使用 Pillow 和微软雅黑。"""

import csv
import html
from functools import lru_cache

from PIL import Image, ImageDraw, ImageFont


def draw(data_source, folder):
    src = data_source
    out = "fig06"
    W, H, S = 1200, 675, 2
    ink = "#142E46"
    muted = "#455E72"
    line = "#C7D7E1"
    teal = "#007168"
    blue = "#225C96"
    rust = "#994A22"
    canvas = Image.new("RGB", (W * S, H * S), "white")
    p = ImageDraw.Draw(canvas)
    svg = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" role="img">',
        "<title>三张凭证共享两种预算时，首轮请求与原样重试的结果</title>",
        "<desc>每笔一千九百元。两组首轮各一单有效，两笔版本冲突。两千元组重试无新增，三千八百元组重试新增一单。</desc>",
        '<rect width="100%" height="100%" fill="white"/>',
    ]

    @lru_cache(None)
    def font(size, bold):
        return ImageFont.truetype("C:/Windows/Fonts/msyh" + ("bd" if bold else "") + ".ttc", size * S)

    def text(x, y, s, size=23, color=ink, bold=False, anchor="start", limit=None):
        f = font(size, bold)
        w = p.textlength(s, font=f) / S
        x0 = x - w * {"start": 0, "middle": 0.5, "end": 1}[anchor]
        assert x0 >= 0 and x0 + w <= W and (not limit or w <= limit), (s, w)
        p.text(
            (x * S, y * S),
            s,
            font=f,
            fill=color,
            anchor={"start": "ls", "middle": "ms", "end": "rs"}[anchor],
        )
        svg.append(
            f'<text x="{x}" y="{y}" font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif" font-size="{size}" font-weight="{700 if bold else 400}" fill="{color}" text-anchor="{anchor}">{html.escape(s)}</text>'
        )

    def segment(x, y, u, v, color=line, weight=2):
        p.line((x * S, y * S, u * S, v * S), fill=color, width=weight * S)
        svg.append(f'<path d="M{x},{y} L{u},{v}" stroke="{color}" stroke-width="{weight}"/>')

    def arrow(x, y, u, color):
        segment(x, y, u, y, color, 2)
        segment(u - 10, y - 6, u, y, color, 2)
        segment(u - 10, y + 6, u, y, color, 2)

    def mark(x, y, c):
        if c == "VALID":
            p.ellipse(((x - 8) * S, (y - 8) * S, (x + 8) * S, (y + 8) * S), fill=teal)
            svg.append(f'<circle cx="{x}" cy="{y}" r="8" fill="{teal}"/>')
        elif c == "BUDGET_EXCEEDED":
            segment(x - 7, y - 7, x + 7, y + 7, rust, 3)
            segment(x + 7, y - 7, x - 7, y + 7, rust, 3)
        elif c == "REPLAY":
            p.ellipse(((x - 8) * S, (y - 8) * S, (x + 8) * S, (y + 8) * S), outline=blue, width=3 * S)
            svg.append(
                f'<circle cx="{x}" cy="{y}" r="7" stroke="{blue}" stroke-width="3" fill="white"/>'
            )
        else:
            for a, b, c, d in [(0, -9, 9, 0), (9, 0, 0, 9), (0, 9, -9, 0), (-9, 0, 0, -9)]:
                segment(x + a, y + b, x + c, y + d, muted, 2)

    def number(val):
        return f"{val:,.0f}"

    labels = {
        "VALID": "建单生效",
        "MVCC_READ_CONFLICT": "版本冲突",
        "REPLAY": "返回旧单",
        "BUDGET_EXCEEDED": "余额不足",
    }
    colors = {"VALID": teal, "MVCC_READ_CONFLICT": muted, "REPLAY": blue, "BUDGET_EXCEEDED": rust}
    text(28, 48, "三张凭证各申请 1,900 元，两组首轮均有两笔冲突", 33, ink, True)
    text(28, 91, "每组先并发提交三笔，再依次重试原请求。每条连线对应同一个请求编号。", 22, muted)
    segment(28, 118, 1172, 118, ink, 2)
    for x, s in [(28, "授权预算"), (266, "首轮并发"), (607, "原样重试"), (941, "最终结果")]:
        text(x, 158, s, 23, ink, True)
    segment(28, 180, 1172, 180)
    rows = []
    for j, group in enumerate(src["budgets"][1:]):
        data = [v for v in src["requests"] if v["id"] == group["id"]]
        pairs = [
            (
                a,
                next(
                    b
                    for b in data
                    if b["stage"] == "重试" and b["first"] == a["line"] and b["request"] == a["request"]
                ),
            )
            for a in data
            if a["stage"] == "首轮"
        ]
        pairs.sort(key=lambda ab: (ab[0]["code"] != "VALID", ab[1]["code"] != "VALID", ab[1]["line"]))
        assert (
            len(pairs) == 3
            and len({a["permit"] for a, b in pairs}) == 3
            and all(a["yuan"] == b["yuan"] == 1900 for a, b in pairs)
        )
        orders = {v["order"] for v in data if v["code"] == "VALID"}
        assert len(orders) == group["orders"] and group["used"] == 1900 * len(orders)
        y = 233 + 206 * j
        text(28, y + 25, number(group["limit"]) + " 元", 32, ink, True)
        text(28, y + 71, "首轮后剩余", 21, muted)
        text(28, y + 107, number(group["limit"] - 1900 * group["valid"]) + " 元", 25, muted, True)
        for k, (a, b) in enumerate(pairs):
            yy = y + 57 * k
            for x, z in [(268, a), (609, b)]:
                c = z["code"]
                mark(x, yy - 9, c)
                label = "新增一单" if z is b and c == "VALID" else labels[c]
                text(x + 23, yy, label, 25, colors[c], c == "VALID", limit=123)
                text(x + 150, yy - 1, "#" + str(z["line"]), 20, muted)
            arrow(491, yy - 9, 573, teal if b["code"] == "VALID" else "#8AA0B0")
            rows.append(
                {
                    "记录": group["id"],
                    "预算元": group["limit"],
                    "请求编号": a["request"],
                    "单笔元": a["yuan"],
                    "首轮序号": a["line"],
                    "首轮状态": a["code"],
                    "重试序号": b["line"],
                    "重试状态": b["code"],
                    "最终订单编号": b["order"] or a["order"] or "",
                    "重试新增订单": int(b["code"] == "VALID"),
                }
            )
        segment(897, y - 29, 897, y + 122)
        text(941, y + 25, str(len(orders)) + " 单", 34, teal, True)
        text(941, y + 71, "已用 " + number(group["used"]) + " 元", 23, ink, True)
        text(941, y + 107, "剩余 " + number(group["limit"] - group["used"]) + " 元", 22, muted)
        segment(28, y + 153, 1172, y + 153)
    text(28, 635, "# 为请求日志中的位置。返回旧单不重复占用预算。每种预算各测一组。", 21, muted)
    text(1172, 635, "R023   /   R024", 20, muted, False, "end")
    (folder / (out + ".svg")).write_text("\n".join(svg + ["</svg>"]), encoding="utf-8")
    canvas.save(folder / (out + ".png"), dpi=(360, 360))
    with (folder / (out + ".csv")).open("w", encoding="utf-8-sig", newline="") as f:
        save = csv.DictWriter(f, fieldnames=rows[0].keys())
        save.writeheader()
        save.writerows(rows)
