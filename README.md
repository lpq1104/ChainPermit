# ChainPermit 链证

许可链上的智能体一次性采购授权与执行验证课程项目。

## 开发入口

1. [统一接口契约](docs/api-contract.md)：四个HTTP服务、请求响应JSON、公共类型、链码、身份、幂等与恢复；全团队唯一接口基线。
2. [开发对接与验收](docs/development-handoff.md)：已确定技术选择、配置交付、开发顺序、联调和通过条件。
3. [成员工作要求](docs/成员工作要求/成员工作要求索引.md)：1—9号各自目录、节点交付、对接人与完成标准。
4. [共享采购样例](shared/fixtures/procurement-v1.json)：固定Task与A—D报价；真实每轮替换关联ID并重算摘要。

当前遵循2026-12-13定稿的v1.0设计基线。1号[采购服务](services/procurement/README.md)已接入OrgP Gateway、授权、人工审批、发证/撤证、消费与订单查询，以及按原交易恢复；代码与本地测试不代表团队真实许可链闭环验收通过。原[项目策划书](链证_ChainPermit_项目策划书.md)与[12天分工](链证_12天简要分工与任务清单.md)保留作背景，开发遵循上方最终规范。

## 持续集成

[GitHub Actions](.github/workflows/ci.yml) 在 PR 更新、推送到 `main` 或手动触发时，使用 Node.js 22 分模块检查。链码和四个服务执行 `npm test`，审计服务另做类型检查，前端和网络自检链码执行构建。链码任务还会运行 `tests` 目录下的仓库自检。

CI 无需私钥、令牌或运行中的 Fabric 网络。空账本、并发提交和网关重启需要在隔离网络单独[真链复验](chaincode/README.md#真链复验)。

## 目录与责任

```text
docs/
  api-contract.md                 唯一接口契约
  development-handoff.md          开发、联调与验收
  成员工作要求/                   个人工作清单与索引
shared/fixtures/                  公共输入样例
```

模块责任如下；实际实现与验收状态见各模块README：

| 目录 | 负责人 |
|---|---|
| network/ | 2号网络与身份 |
| chaincode/ | 3/4号同一TypeScript链码包 |
| services/procurement/ | 1号采购后端与恢复 |
| services/supplier/ | 5号报价与OrgS确认 |
| services/agent/ | 6号真实AI与工具 |
| services/audit/ | 7号OrgA审计 |
| web/ | 8号三角色前端 |
| tests/、artifacts/ | 9号跨模块验收与脱敏结果 |


