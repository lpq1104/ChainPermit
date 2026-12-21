# 实验结果与原始记录

正式批次在Git中只保留summary.json和batch-manifest.json。逐轮请求、响应、环境、提交、数据库和执行日志属于原始实验数据，本地保留但不自动加入Git。历史已经提交的预跑证据不受.gitignore影响，也没有被本次清理删除。

2026-12-21本地归档：`artifacts/private/experiment-raw-20261221.zip`，包含formal-01及prerun-67/68/69的完整原始数据。归档1191个文件经逐文件SHA-256校验后，散落原始目录才被清理。校验信息在同目录archive-verification.json，private目录整体忽略。

formal-01原始结果为176轮：173条通过，3条HEALTH断言失败；这3条同时缺少失败路径的commit.json，统计因此将其归为invalid，不能宣称176/176通过。原始失败不改写。rawArchiveSHA256及批次参数见batch-manifest.json。

需要复算时，将归档解压到 `artifacts/private/restored/`，运行：

```powershell
node tests/scripts/summarize.mjs formal-01 --source-root artifacts/private/restored
```

输出留在恢复目录，不覆盖仓库精简汇总。没有原始轮次时统计程序会拒绝覆盖已有汇总。课程若要求提交原始数据，请将本地归档作为独立实验附件交付，不通过git add -f把上千个文件重新加入仓库。
