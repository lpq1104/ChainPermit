---
marp: true
size: 16:9
paginate: true
title: 链证 ChainPermit｜课程项目答辩
description: 主管授权下的智能体采购
style: |
  section {
    background: #f7f9f8;
    color: #17383d;
    font-family: "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
    font-size: 27px;
    line-height: 1.5;
    padding: 64px 88px 58px;
    justify-content: flex-start;
  }
  section:not(.cover) > :first-child { margin-top: 0; }
  section:not(.cover) > :last-child { margin-bottom: 0; }
  h1 {
    color: #123c42;
    font-size: 48px;
    line-height: 1.18;
    margin: 0 0 18px;
  }
  h2 {
    color: #086b72;
    font-size: 31px;
    margin: 19px 0 8px;
  }
  p { margin: 0 0 18px; }
  strong { color: #086b72; }
  code {
    background: #e6efee;
    color: #144a51;
    font-size: .86em;
    padding: .07em .24em;
  }
  table {
    display: table;
    width: 100%;
    margin: 0 0 18px;
    font-size: 24px;
  }
  th, td { padding: 12px 17px; }
  th {
    background: #e5efed;
    color: #17383d;
    text-align: left;
  }
  blockquote {
    border-left: 3px solid #63a7a3;
    color: #42666c;
    font-size: 19px;
    margin: 21px 0 0;
    padding: 0 0 0 14px;
  }
  blockquote p { margin: 0; }
  section::after { color: #42666c; font-size: 18px; }
  section.cover {
    background: #103b41;
    border-left: 16px solid #63a7a3;
    color: #dce9e7;
    justify-content: center;
  }
  section.cover h1 { color: #fff; font-size: 78px; }
  section.cover h2 { color: #b1dfda; font-size: 40px; margin: 0 0 38px; }
  section.cover p { margin: 0; }
  section.evidence h1 { margin-bottom: 12px; }
  section.evidence p:has(> img) {
    background: #eef2f1;
    border: 1px solid #c5d6d4;
    border-radius: 8px;
    height: var(--crop-height);
    margin: 0;
    overflow: hidden;
    position: relative;
    width: 1040px;
  }
  section.evidence img {
    height: auto;
    left: -181px;
    max-height: none;
    max-width: none;
    position: absolute;
    top: var(--crop-top);
    width: 1391px;
  }
  section.quote { --crop-height: 113px; --crop-top: -3310px; }
  section.quote table { font-size: 21px; margin-bottom: 16px; width: 1040px; }
  section.quote th, section.quote td { padding: 6px 14px; }
  section.quote tbody tr:nth-child(3) td {
    background: #dcefeb;
    color: #10575d;
    font-weight: 700;
  }
  section.permit { --crop-height: 321px; --crop-top: -4420px; }
  section.supplier { --crop-height: 495px; --crop-top: -460px; }
  section.audit { --crop-height: 423px; --crop-top: -596px; }
  section.roles th:first-child, section.roles td:first-child { white-space: nowrap; }
  section.results th, section.results td { text-align: center !important; }
  section.results td { color: #086b72; font-size: 64px; font-weight: 700; }
  section.results td:last-child { color: #834722; }
  section.close h2 { margin-top: 25px; }
---

<!-- _class: cover -->
<!-- _paginate: false -->

# 链证 ChainPermit

## 主管授权下的智能体采购

Hyperledger Fabric 课程项目答辩

---

<!-- _class: roles -->

# 三个组织如何完成一笔采购

| 组织 | 职责 | 业务结果 |
| --- | --- | --- |
| 采购 OrgP | 主管建任务并授权。AI 提案，主管审批并显式发证 | 智能体凭一次性凭证创建订单 |
| 供应商 OrgS | 从本组织节点读取并核验订单 | 确认订单，记录一次模拟接单 |
| 审计 OrgA | 从本组织节点读取订单和关联历史 | 复查授权、执行和材料 |

**业务写入须满足 OrgP 与 OrgS 共同背书。**

> 主管的业务审批与组织对交易的背书是两个环节。

---

<!-- _class: evidence quote -->

# AI 从合格报价中选出 C

10 个键盘，预算 ¥2,000，3 天内到货，保修至少 24 个月，优先更快到货。

| 报价 | 总价 | 到货 | 保修 | 判断 |
| --- | ---: | ---: | ---: | --- |
| A | ¥1,400 | 5 天 | 24 个月 | 超出交期 |
| B | ¥1,700 | 1 天 | 12 个月 | 保修不足 |
| C | ¥1,900 | 2 天 | 24 个月 | 合格，到货最快 |
| D | ¥1,800 | 3 天 | 36 个月 | 合格，晚于 C |

![同一笔真实预跑归档中的方案回看，报价 C 为 1900 元](../../artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/01-waiting-approval.png)

---

<!-- _class: evidence permit -->

# 主管审批后另行发证

**人工批准方案** 后，主管单独点击 **显式发证**。

链码在同一交易中消耗凭证、占用预算并创建订单。

![真实主管页中的发证按钮及已消费凭证](../../artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/02-completed.png)

> 真实预跑中 Run 为 `Completed`，凭证为 `Consumed`，预算占用 ¥1,900。

---

<!-- _class: evidence supplier -->

# 供应商核验后确认接单

OrgS 节点读到同一笔订单。归档记录显示 **1 条确认、1 条本地接单**。

![真实供应商页的已确认订单、确认交易和 OrgS 查询来源](../../artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/03-supplier-confirmed.png)

---

<!-- _class: evidence audit -->

# 审计从 OrgA 追溯同一笔订单

从订单号查到授权、审批、凭证与执行记录，还能展开五类历史。

![真实审计页的关联对象、五类历史和 OrgA 查询来源](../../artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/04-independent-audit.png)

---

# 交易待查时沿用原编号

| 页面遇到的情况 | 页面动作 |
| --- | --- |
| `202` 或 `UNKNOWN` | 记下原 `operationId`，显示待查 |
| 查询到 `VALID` | 回读原业务对象，更新页面 |
| 查询到 `INVALID` | 展示交易失败，按业务状态判断能否重试 |
| 刷新页面 | 按原 Run、订单或操作号恢复查询 |

> `VALID` 表示一笔交易有效。`Confirmed` 表示订单已经确认接单。

---

# 材料核验与采购停服复查

## 三类材料均完成核验

报价快照、智能体轨迹和执行日志均完成登记回读与文件核验。

**原件 `MATCH`　　改动 `MISMATCH`　　缺文件 `MISSING`**

## 采购应用停服期间仍可只读核验

OrgS 读到原已确认订单，OrgA 读到五类历史。采购应用随后恢复。

> 证据来自同一笔订单的真实接口收尾核验。

---

<!-- _class: results -->

# 正式实验执行 176 轮

| 执行轮次 | 通过 | 健康检查失败 |
| ---: | ---: | ---: |
| 176 | 173 | 3 |

- 批次 `formal-01`，冻结基线 `freeze-20261221-r1`
- 3 轮失败均为 `CP-HEALTH-001`，缺少 `commit.json`，汇总记为 `invalid`
- 真实页面演示独立取证，最后一次续验 **24 项检查通过**

> 页面闭环属于真实预跑，`formal=false`。正式轮次以批次汇总为准。

---

# 两种实现的非 AI 闭环耗时

| 实现与场景 | 通过 / 执行 | 端到端中位数 | 端到端 P95 |
| --- | ---: | ---: | ---: |
| 本地 SQLite 对照 | 30 / 30 | 0.109 秒 | 0.481 秒 |
| 三组织 Fabric 闭环 | 30 / 30 | 11.73 秒 | 13.83 秒 |

两组都执行预算约束、一次性凭证和请求幂等。

Fabric 组使用跨组织共同背书，支持各组织独立查询。

> 数据来自 `formal-01` 的 `CP-DB-001` 与 `CP-LOOP-001`，取各执行器报告的端到端耗时。

---

<!-- _class: close -->

# 验证结果与适用范围

## 一次授权采购可以复查到最终接单

同一订单关联主管审批、一次性凭证、智能体执行和供应商确认，OrgA 可独立复查。

## 本轮范围

固定商品和报价，单类采购，模拟接单。支付与物流在实验范围之外。

页面上的真实撤销流程仍待复验。
