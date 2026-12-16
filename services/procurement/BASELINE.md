# 采购端测试基线复验

2026-12-16；对应工作list第1、2项。未接入真实Fabric，未修改生产业务流程。

## 环境与命令

默认Node 26.5.0、npm 11.13.0。使用npm缓存中的独立Node 22.13.1完成最终复验，不替换全局安装。
`.node-version`记录本模块此次验证的Node版本；该文件本身不会自动切换Node。

在services/procurement目录执行PowerShell：

```powershell
npm.cmd exec --yes --package=node@22.13.1 --cache "$env:TEMP/chainpermit-npm-cache" --call "node --version && npm run check && npm test"
```

首次获取临时Node需要访问npm源。已使用Node 22.13.1的普通开发终端可直接运行：

```powershell
node --version
npm.cmd run check
npm.cmd test
```

测试只使用临时数据库及本地临时端口，不读取业务.env，不清空业务库。

## 结果

| 检查 | 实际结果 |
|---|---|
| Node版本 | v22.13.1 |
| TypeScript严格检查 | 通过 |
| Prettier格式检查 | 通过 |
| TypeScript编译 | 通过 |
| node:test | 19项，通过19，失败0，取消0，跳过0 |
| 进程重启恢复测试 | 通过，保留同一Operation和txId并显示UNKNOWN |
| 供应商响应体超时测试 | 通过；发送响应头后不结束响应体，最终拒绝 |

Node 22输出内置SQLite的ExperimentalWarning，测试未屏蔽此提示。

## 本轮发现与处理

1. 沙箱内类型和格式检查通过，编译覆盖旧dist产物时TS5033/EPERM；同一测试命令在沙箱外可以编译。未修改ACL、关闭安全软件或删除构建目录，未确认更底层的系统权限原因。若再次出现，应先核对执行环境及写入权限，不应直接判为TypeScript业务错误。
2. 编译恢复后，原测试在Node 26及Node 22均出现18/19通过，失败在供应商首次正常报价请求。正常请求和故意挂起的响应共用200ms，容易受首次fetch初始化与机器负载影响。
3. 仅修改现有测试：正常请求使用5000ms；挂起响应使用1000ms；新增断言确认服务确实已发送响应头，保留正文读取超时检验。生产supplierTimeoutMs默认值及实现未改。
4. 修正后使用上述Node 22命令重新检查、编译及执行全套测试，退出码0。

此基线覆盖当前采购应用本地能力，不是链上VALID、真实证书签名或团队闭环验收结果。
