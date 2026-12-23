# 最终冻结核验：freeze-20261221-r1

**冻结前核验通过。** 业务代码基线为Git `933dc9e0bdc58e201c88cbce329cb614ac3a1074`；新增核验脚本、状态、证据与文档尚待提交，不将基线SHA误作新增文件的提交SHA。精确文件摘要和部署信息以 `artifacts/freeze-20261221/freeze-manifest.json` 为准。

## 通过证据

- Node22链码46项回归通过；采购、供应商、AI、审计完整本地测试通过；前端和网络自检链码构建通过。
- 主网络及隔离网络三组织运行文件，分别与当前源码重建产物逐项SHA-256相同。
- AC-06隔离空业务账本18项检查通过：五类记录空页、四类角色查询、三个real HTTP服务health=200，以及无业务写入、主网络保护断言。
- 主账本高度/块摘要、四个主节点容器ID及挂载、主身份映射摘要前后全部相同。
- AC-08和真实AI页面闭环沿用已归档通过证据，此次未调用模型。

## 隔离部署

项目/网络为 `chainpermit-ac06`，容器前缀 `ac06-`，账本为独立新卷，宿主端口偏移20000且仅绑定127.0.0.1。身份使用已有证书的独立本地副本，不重新签发或覆盖主身份。配置、私钥副本和临时SQLite在被Git忽略的 `network/evidence/ac06-isolated/`，不得提交。

主通道仍为 `chainpermit 1.1 / sequence 1`，未升级、重建或清库。隔离业务定义为 `chainpermit freeze-20261221 / sequence 1`，包ID `chainpermit_freeze-20261221:802ddbb254ed0937b9f28d80b7f41842c4fa470f25ffc3f338c2b7dc58d60c10`。自检定义cpnetcheck 1.0/sequence 1。版本标签不同，但执行文件均与当前构建一致。

隔离HTTP服务使用当前代码、隔离连接、3141/3142/3143端口和独立SQLite。第一次业务写入前检查，随后再次核对五类记录仍为空，隔离账本高度未增长。临时HTTP服务已停止，隔离容器/卷保留复查，不用作正式实验网络。

两次脚本失败分别为ListRecords不支持Evidence类型，以及Docker挂载数组顺序变化误判。失败证据保留，修正后在同一空业务账本通过。成功记录为 `ac06-isolated-result.json`，失败为 `ac06-isolated-attempt-1/2.json`。

## 冻结规则与后续

AC-06关闭；AC-08新交易恢复场景关闭，旧UNKNOWN缺原交易原文仍需人工核对；AI正常真实闭环通过。旧报告中的“线上源码落后、AI仅mock、OrgS启动未交付、AC-08待修”为历史结论。

模型参数固定为学校网关DeepSeek-V4.1-Flash、temperature=0、maxTokens=4096、timeoutMs=60000。清单不含密钥/令牌/私钥。后续业务代码、锁文件、身份映射或模型参数更新，须更新摘要并重验受影响项。

正式176轮尚未完成，预跑不补算。下一步准备正式执行/统计入口，补齐材料三态、采购离线独立审计及未覆盖子项，再做正式实验、报告/PPT/录像和彩排。正式实验期间不清卷、不重建、不升级链码，由1号统一管理备份、故障窗口和恢复。

## 复查入口

`freeze-inventory.mjs`采集摘要；设置DOCKER_PATH后运行`freeze-runtime.mjs`，加`--isolated`比对隔离文件。`prepare-ac06-isolation.mjs`仅首次准备，目录存在时拒绝覆盖。在WSL运行隔离目录run-isolated.sh部署；设置DOCKER_PATH、NODE22_PATH后运行`verify-ac06-isolation.mjs`验证空账本和临时HTTP服务。


## 冻结前检查归档

原 freeze-check-20261221.md 的最终核验入口与结果已由本文及 artifacts/freeze-20261221/ 接续。完整冻结前检查原文可在 Git 提交 1d7c3d5 中读取。旧报告中的该文件名属于历史引用。

`node tests/scripts/freeze-inventory.mjs` 采集源码与配置摘要，`node tests/scripts/freeze-runtime.mjs` 核对运行包，后者需要配置 DOCKER_PATH。两者均不自动授权部署或冻结。
