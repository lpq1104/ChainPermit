import { parseArgs } from "node:util";
import ledger from "../fixtures/ledger.json" with { type: "json" };
import { mockAuditOrder } from "./mock.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    json: { type: "boolean" },
    "missing-approval": { type: "boolean" },
  },
});

function main() {
  if (process.env.SERVICE_MODE && process.env.SERVICE_MODE !== "mock") {
    console.error("仅供 mock 样例。真实查询请使用 npm run snapshot -- 订单号");
    process.exitCode = 1;
    return;
  }
  if (positionals.length > 1) {
    console.error("仅接受一个样例号、订单编号或执行编号");
    process.exitCode = 1;
    return;
  }

  const result = mockAuditOrder(positionals[0] ?? ledger.caseId, values["missing-approval"]);
  if (!result.ok) process.exitCode = 1;
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (!result.ok) {
    console.error(result.error.code, result.error.message);
    return;
  }

  const { grant, approval, permit, execution, order, missing } = result.data;
  const plan = order.planSnapshot;
  console.log("ChainPermit 审计样例", ledger.caseId, "· 数据来源", result.meta.mode);
  console.log("执行编号", execution.executionId);
  console.log("订单编号", order.orderId);
  console.log("授权编号", grant.grantId, "· 审批编号", approval?.approvalId ?? "缺失");
  console.log("凭证编号", permit.permitId);
  console.log("供应商", order.supplierId, "· 报价", plan.quoteId, plan.quoteVersion);
  console.log("采购金额", order.amount, "分", `(${(order.amount / 100).toFixed(2)} 元)`);
  console.log("预算占用", grant.budgetUsed, "/", grant.budgetLimit, "分");
  console.log("凭证状态", permit.status, "· 订单状态", order.status);
  console.log("报价文件登记摘要", ledger.evidence.sha256);
  if (missing.length) console.log("缺少关联", missing.join(", "));
}

main();
