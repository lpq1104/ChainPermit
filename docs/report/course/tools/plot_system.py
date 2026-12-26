"""由 check_evidence.py --figures 调用，使用 Pillow 和微软雅黑。"""

import html
import math
from functools import lru_cache

from PIL import Image, ImageDraw, ImageFont


def draw(data_source, folder):
    im = p = sv = H = None
    assert data_source["version"].startswith("d82801a")
    ink = "#142E46"
    muted = "#41596B"
    teal = "#006F66"
    blue = "#225C96"
    rust = "#914822"
    gray = "#C1CFD9"
    white = "#FFFFFF"
    light = "#F0F5F8"
    sea = "#E9F5F2"
    sand = "#FAF1E9"
    navy = "#1B405D"
    W = 1440
    S = 2

    @lru_cache(None)
    def font(size, b=False):
        return ImageFont.truetype("C:/Windows/Fonts/msyh" + ("bd" if b else "") + ".ttc", size * S)

    def start(h, title):
        nonlocal im, p, sv, H
        H = h
        im = Image.new("RGB", (W * S, h * S), white)
        p = ImageDraw.Draw(im)
        sv = [
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{h}" viewBox="0 0 {W} {h}" role="img"><title>{html.escape(title)}</title><rect width="100%" height="100%" fill="white"/>'
        ]

    def text(x, y, s, size=30, c=ink, b=False, a="left", width=None):
        f = font(size, b)
        w = p.textlength(s, font=f) / S
        left = x - w * {"left": 0, "center": 0.5, "right": 1}[a]
        if left < 0 or left + w > W or (width and w > width) or y + size * 0.38 > H:
            raise ValueError((s, x, y, left, w, width))
        y = y + size * 0.36
        p.text((round(left * S), round(y * S)), s, font=f, fill=c, anchor="ls")
        sv.append(
            f'<text x="{left:.2f}" y="{y:.2f}" font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif" font-weight="{700 if b else 400}" font-size="{size}" fill="{c}">{html.escape(s)}</text>'
        )

    def mid(x, y, s, size=30, c=ink, b=False, width=None):
        text(x, y, s, size, c, b, "center", width)

    def line(x, y, u, v, c=gray, t=2, dash=0):
        if dash:
            dist = math.hypot(v - y, u - x)
            a = 0
            while a < dist:
                i = a / dist
                j = min((a + dash) / dist, 1)
                p.line(
                    (
                        (x + (u - x) * i) * S,
                        (y + (v - y) * i) * S,
                        (x + (u - x) * j) * S,
                        (y + (v - y) * j) * S,
                    ),
                    fill=c,
                    width=t * S,
                )
                a += dash * 1.65
        else:
            p.line((x * S, y * S, u * S, v * S), fill=c, width=t * S)
        d = f' stroke-dasharray="{dash} {dash * 0.65}"' if dash else ""
        sv.append(f'<path d="M{x},{y} L{u},{v}" fill="none" stroke="{c}" stroke-width="{t}"{d}/>')

    def arrow(x, y, u, v, c=muted, t=3, dash=0, a=15):
        ang = math.atan2(v - y, u - x)
        q = math.cos(ang)
        w = math.sin(ang)
        line(x, y, u - q * a * 0.65, v - w * a * 0.65, c, t, dash)
        s = [
            (u, v),
            (u - q * a + w * a * 0.5, v - w * a - q * a * 0.5),
            (u - q * a - w * a * 0.5, v - w * a + q * a * 0.5),
        ]
        p.polygon([(round(x * S), round(y * S)) for x, y in s], fill=c)
        sv.append(
            '<polygon fill="' + c + '" points="' + " ".join(f"{x:.1f},{y:.1f}" for x, y in s) + '"/>'
        )

    def rect(x, y, w, h, fill=white, stroke=None, t=2):
        p.rectangle((x * S, y * S, (x + w) * S, (y + h) * S), fill=fill, outline=stroke, width=t * S)
        sv.append(
            f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{fill}" stroke="{stroke or "none"}" stroke-width="{t}"/>'
        )

    def node(x, y, r=9, c=teal, fill=white, t=4):
        p.ellipse(
            ((x - r) * S, (y - r) * S, (x + r) * S, (y + r) * S), fill=fill, outline=c, width=t * S
        )
        sv.append(
            f'<circle cx="{x}" cy="{y}" r="{r - t / 2}" fill="{fill}" stroke="{c}" stroke-width="{t}"/>'
        )

    def save(num):
        slug = f"fig{num:02d}"
        (folder / (slug + ".svg")).write_text("\n".join(sv + ["</svg>"]), encoding="utf-8")
        im.save(folder / (slug + ".png"), dpi=(450, 450))

    def title(x, s, w):
        mid(x, 32, s, 31, navy, True, w)

    def lane(y, lbl, ct, cs):
        rect(0, y, 211, 102, light)
        mid(105, y + 51, lbl, 31, navy, True, 198)
        mid(522, y + 51, ct, 30, ink, False, 538)
        mid(1123, y + 51, cs, 30, ink, False, 609)

    # 图 2。应用服务内的签名身份和同一通道的三个节点分开。
    start(581, "应用入口、三个组织和 Fabric 网络")
    rect(0, 4, W, 78, light)
    mid(720, 44, "主管、供应商和审计员使用各自的会话，经登录网关访问对应服务", 33, navy, True)
    xs = (235, 720, 1205)
    for x, (name, service, identity, peer, cap) in zip(
        xs,
        [
            (
                "采购组织  OrgP",
                "采购服务与智能体程序",
                "主管证书、智能体证书",
                "OrgP 节点",
                "业务背书和记账",
            ),
            (
                "供应组织  OrgS",
                "供应服务与三个报价席位",
                "每个席位使用各自证书",
                "OrgS 节点",
                "业务背书和记账",
            ),
            ("审计组织  OrgA", "审计服务", "审计员证书", "OrgA 节点", "读取本地账本并核验"),
        ],
    ):
        arrow(x, 82, x, 126)
        mid(x, 158, name, 35, ink, True, 449)
        mid(x, 214, service, 31, ink, False, 436)
        mid(x, 262, identity, 29, muted, False, 435)
        arrow(x, 294, x, 337, teal if x != 1205 else blue, 3, 0 if x != 1205 else 10)
        rect(x - 211, 352, 422, 105, sea if x != 1205 else light)
        mid(x, 382, peer, 32, teal if x != 1205 else blue, True)
        mid(x, 428, cap, 29, ink)
        line(x, 457, x, 494, muted, 3)
    for x in (478, 962):
        line(x, 119, x, 455, gray, 2)
    line(24, 494, 1416, 494, muted, 3)
    mid(
        720,
        543,
        "同一通道 chainpermit　　共用一个排序节点　　三个组织的节点各自保存账本",
        30,
        muted,
        False,
        1420,
    )
    save(2)

    # 图 3。主体分行，处理步骤按时间依次展开。
    start(568, "询价评审、主管决定和智能体执行")
    for x, s in [(408, "候选筛选"), (793, "报价评审"), (1200, "决定与执行")]:
        title(x, s, 340)
    line(0, 69, W, 69, ink, 3)
    for i, s in enumerate(["智能体程序", "外部模型", "采购主管", "采购服务"]):
        y = 76 + i * 120
        rect(0, y, 198, 115, light)
        mid(99, y + 57, s, 31, navy, True, 185)
        line(198, y + 117, W, y + 117, gray)
    for x in (601, 993):
        line(x, 72, x, 551, gray, 2, 9)

    def action(x, y, s, c=ink, sz=31, sub=None):
        mid(x, y - (19 if sub else 0), s, sz, c, True, 384)
        if sub:
            mid(x, y + 27, sub, 27, muted, False, 387)

    action(402, 133, "检查资格与硬约束", teal, 31, "无合格项即停止")
    action(402, 253, "读取合格报价", blue, 31, "需求、规格与偏好")
    action(796, 253, "给出一项推荐", blue, 31, "报价编号、版本和理由")
    action(796, 133, "核对编号和版本", teal, 31, "不匹配即拒绝")
    action(796, 373, "采纳或说明改选理由", ink, 30, "本轮报价发生变化须重评")
    action(1210, 373, "批准方案并签发凭证", ink, 30, "两次独立操作")
    action(1210, 133, "读取凭证并发起消费", teal, 30, "仅限已获批的方案")
    action(1210, 493, "提交链码交易", teal, 31, "提交有效后才建单")
    action(397, 373, "设定采购要求与授权", ink, 30, "受邀供应商按要求报价")
    line(237, 373, 222, 373, muted, 3)
    line(222, 373, 222, 133, muted, 3)
    arrow(222, 133, 259, 133, muted, 3)
    mid(580, 493, "核验方案与主管选定的报价是否一致", 29, ink, False, 720)
    arrow(402, 178, 402, 209, blue)
    arrow(537, 253, 651, 253, blue)
    arrow(796, 209, 796, 177, teal)
    line(949, 132, 978, 132, muted, 3)
    line(978, 132, 978, 373, muted, 3)
    arrow(978, 373, 955, 373, muted, 3, 0, 12)
    arrow(796, 417, 796, 467, muted)
    line(858, 493, 1011, 493, muted, 3)
    line(1011, 493, 1011, 373, muted, 3)
    arrow(1011, 373, 1040, 373, muted, 3)
    arrow(1210, 325, 1210, 179, teal, 3)
    line(1370, 133, 1411, 133, teal, 3)
    line(1411, 133, 1411, 493, teal, 3)
    arrow(1411, 493, 1350, 493, teal, 3)
    save(3)

    # 图 4。授权和凭证分别撤销，订单另行确认。
    start(448, "五类链上记录之间的基数和状态关系")
    for i, (x, name, en) in enumerate(
        [
            (118, "任务授权", "Grant"),
            (421, "方案审批", "Approval"),
            (720, "凭证", "Permit"),
            (1019, "执行记录", "Execution"),
            (1322, "订单", "Order"),
        ]
    ):
        rect(x - 114, 67, 228, 111, sea if i == 2 else light)
        mid(x, 99, name, 33, teal if i == 2 else ink, True, 215)
        mid(x, 151, en, 29, muted)
        if i < 4:
            nx = [421, 720, 1019, 1322][i]
            arrow(x + 115, 122, nx - 116, 122, muted)
            mid((x + nx) / 2, 30, ["可有多份", "最多一张", "至多一次", "生成一单"][i], 28, muted)
    line(5, 208, 1435, 208, gray, 2)
    for lbl, y in [("授权状态", 260), ("凭证状态", 333), ("订单状态", 406)]:
        text(18, y, lbl, 31, navy, True)
    for y, t, u, detail in [
        (260, "有效", "已撤销", "阻止该授权下所有凭证的新消费"),
        (333, "有效", "已消费或已撤销", "两种终态均不可再次消费"),
        (406, "待确认", "已确认", "由中选供应商另行提交确认交易"),
    ]:
        mid(373, y, t, 30, ink, True)
        arrow(474, y, 574, y, muted, 3)
        mid(723, y, u, 30, teal if y != 260 else rust, True)
        text(921, y, detail, 29, muted, width=505)
    save(4)

    # 图 5。共享读版本示意，不使用真实交易号。
    start(496, "共享预算的两笔交易在提交时验证读取版本")
    for x, s in [(101, "请求"), (406, "模拟执行"), (809, "按顺序验证"), (1227, "预算结果")]:
        title(x, s, 360)
    line(0, 69, W, 69, ink, 3)
    for i, (name, check, why, used, delta, c) in enumerate(
        [
            ("甲", "版本仍为 v", "提交有效", "已用 1,900 元", "预算版本更新为 v′", teal),
            ("乙", "版本已为 v′", "读版本冲突", "仍为 1,900 元", "本次写入不生效", rust),
        ]
    ):
        y = 151 + i * 181
        mid(99, y, "请求" + name, 32, ink, True)
        arrow(176, y, 237, y)
        mid(406, y - 26, "读取版本 v", 31, navy, True)
        mid(406, y + 26, "拟占用 1,900 元", 29, muted)
        arrow(564, y, 650, y)
        mid(809, y - 26, check, 32, c, True)
        mid(809, y + 26, why, 30, ink)
        arrow(967, y, 1038, y, c)
        rect(1057, y - 57, 372, 115, sea if not i else sand)
        mid(1243, y - 25, used, 33, c, True)
        mid(1243, y + 26, delta, 28, muted)
    arrow(809, 210, 809, 275, muted, 3, 8)
    line(0, 417, W, 417, ink, 2)
    mid(
        720,
        458,
        "有效交易共同写入　　授权预算　＋　凭证状态　＋　执行记录　＋　订单　＋　请求索引",
        29,
        navy,
        True,
        1420,
    )
    save(5)

    # 图 7。第 2 轮审计端读取的五条 VALID 记录。
    order = data_source["loops"][1]
    history = [v for v in data_source["ledger"] if v["loop"] == 2]
    assert len(history) == 5 and all(
        v["state"] == "VALID" and v["endorsers"] == "OrgPMSP + OrgSMSP" for v in history
    )
    assert (
        history[3]["tx"] == order["tx"]
        and history[4]["tx"] == order["confirm"]
        and order["amount"] == 1900
    )
    assert order["final"] == "supplier_02"
    start(547, "第二轮订单的五笔链上交易与业务变化")
    rect(0, 0, W, 71, light)
    text(19, 34, "订单  " + order["order"][:12] + "…", 30, navy, True)
    mid(733, 34, "中选供应商 02 号", 30, navy, True)
    text(1418, 34, "审批与订单的方案摘要  " + order["planHash"][:10] + "…", 29, navy, True, "right")
    for x, s in [(90, "交易"), (400, "业务签名身份"), (757, "主要变化"), (1173, "交易号前缀")]:
        text(x, 116, s, 29, muted, True)
    line(0, 151, W, 151, ink, 2)
    line(38, 194, 38, 497, gray, 4)
    for i, (en, cn, who, change) in enumerate(
        [
            ("CreateGrant", "创建授权", "采购主管", "预算上限 2,000 元"),
            ("ApprovePlan", "审批方案", "采购主管", "批准 02 号的 1,900 元方案"),
            ("IssuePermit", "签发凭证", "采购主管", "该次审批关联一张凭证"),
            ("ConsumePermitAndCreateOrder", "消费并建单", "采购智能体", "已用 1,900 元，等待确认"),
            ("ConfirmOrder", "供应商确认", "02 号供应商", "订单状态变为已确认"),
        ]
    ):
        r = history[i]
        assert r["method"] == en
        y = 193 + i * 76
        c = teal if i == 3 else ink
        if i == 3:
            rect(72, y - 36, 1368, 73, sea)
        node(38, y, 11, c, c if i == 3 else white)
        text(90, y, cn, 31, c, True)
        text(400, y, who, 30, c)
        text(757, y, change, 29, c, width=407)
        text(1173, y, r["tx"][:12], 28, c, False, width=265)
    line(0, 544, W, 544, ink, 2)
    save(7)
