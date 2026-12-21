# 人工运行与检查

本机页面：http://127.0.0.1:5173/ 。采购3101、供应商3102、审计3103、AI3104。正式矩阵故障测试期间服务可能短暂停止；请在批次结束、四服务health均200后进行人工写入测试。

## 先检查已有结果（无需再调用模型）

主管页按保存编号查询/恢复：taskId=`closeout_20261220_03_task`，runId=`closeout_20261220_03_run`。Run应为Completed，方案为报价C、190000分，Plan为Approved、Permit为Consumed。主管审批和显式发证是分开的动作，恢复查询不应重新提交它们。

供应商页和审计页使用订单：

`o_35714a32032edb5513a7b078a01a5c9e9963b7bae82b21bbabfc6ed8ff9b05b6`

供应商应显示Confirmed，确认交易非空，来源为OrgS。刷新不应新增确认。审计应显示OrgA及peer0.orga.example.com、Grant/Approval/Permit/Execution/Order五类历史。业务Confirmed与交易VALID含义不同，分别核对。

## 材料核验

审计页先查询上述订单，再分别选择原文件。不要复制粘贴后额外添加换行或改变编码：摘要按文件原始字节核对。

| evidenceId | 原文件（项目根目录下） |
|---|---|
| materials_20261221_01_quote_snapshot | artifacts/material-closeout/materials_20261221_01/QUOTE_SNAPSHOT.json |
| materials_20261221_01_agent_trace | artifacts/material-closeout/materials_20261221_01/AGENT_TRACE.json |
| materials_20261221_01_execution_log | artifacts/material-closeout/materials_20261221_01/EXECUTION_LOG.json |

原件应MATCH；修改副本再核验应MISMATCH；勾选不提供文件应MISSING。REGISTERED只表示有登记，不能当作文件已匹配。

## 需要重新启动时

保留network/organizations、Docker账本卷、各服务data及本机.env。已有网络使用network/scripts/98-repair.sh恢复；不要用重置/全新部署入口修复已有数据。正式网络和ac06隔离网络是两个Compose项目，主网络入口始终为network/。

宿主使用Node22，先检查`node --version`。在各自独立终端进入目录启动：

| 目录 | 命令 |
|---|---|
| services/procurement | npm start |
| services/supplier | npm start |
| services/audit | npm run serve |
| services/agent | npm run start:real |
| web | npm run dev -- --host 127.0.0.1 |

先恢复网络，再启动采购/供应商/审计，health正确后启动AI和页面。已监听的端口不重复启动第二实例；尤其SQLite服务必须避免同库双进程。本机配置已准备，密钥和角色会话在被Git忽略的.env/.env.local中，不应放入提交。AI启动进程继承的旧DEEPSEEK_API_KEY会覆盖.env，重启前应核对当前终端环境。

## 自己创建新任务时

每轮用全新手工前缀，例如manual_20261221_01，绑定同轮Task/Grant/Run/Approval。按页面顺序创建Task→Grant→启动Run→等待方案→人工审批→显式发证→等待Completed→供应商确认→OrgA审计。该操作会调用学校模型网关并真实写入开发链。

遇到202/UNKNOWN或响应中断，保存原operationId/requestId/txId并按原编号查询；不要换号重买或删库绕过。未确认VALID的审批/撤销不能当作已成功。人工测试样本与正式批次分开编号，不补算进formal-*数据。
