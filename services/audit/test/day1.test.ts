import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import shared from "../../../shared/fixtures/procurement-v1.json" with { type: "json" };
import ledger from "../fixtures/ledger.json" with { type: "json" };
import { mockAuditOrder } from "../src/mock.ts";

const { grant, approval, permit, execution, order, evidence } = ledger;
const plan = order.planSnapshot;

function sha256(input: string | Buffer) {
  return createHash("sha256").update(input).digest("hex");
}

test("共享报价 C、订单快照、金额和预算一致", () => {
  assert.deepEqual(plan, shared.planSnapshot);
  assert.deepEqual(approval.planSnapshot, plan);
  assert.equal(plan.grantId, grant.grantId);
  assert.equal(plan.taskId, grant.taskId);
  assert.equal(grant.budgetLimit, shared.task.budgetLimit);
  assert.equal(grant.budgetUsed, shared.expected.budgetUsedAfterConsume);
  assert.ok(grant.budgetUsed <= grant.budgetLimit);
  assert.equal(plan.quantity * plan.unitPrice, plan.amount);
  for (const record of [approval, permit, order]) {
    assert.equal(record.supplierId, plan.supplierId);
    assert.equal(record.amount, plan.amount);
    assert.equal(record.amount, grant.budgetUsed);
  }
});

test("身份、审批、凭证、执行、订单和确认编号逐项关联", () => {
  assert.equal(approval.approvalId, shared.ids.approvalId);
  assert.equal(approval.approverIdentity, grant.principalId);
  assert.equal(permit.agentIdentity, grant.agentIdentity);
  assert.equal(execution.callerIdentity, permit.agentIdentity);
  assert.equal(execution.requestId, shared.ids.requestId);
  assert.equal(approval.grantId, grant.grantId);
  for (const record of [permit, execution]) {
    assert.equal(record.grantId, grant.grantId);
    assert.equal(record.approvalId, approval.approvalId);
  }
  const permitId = "p_" + sha256(JSON.stringify(["CP_PERMIT_V1", approval.approvalId]));
  const executionId = "e_" + sha256(JSON.stringify([
    "CP_EXEC_V1", execution.callerIdentity, execution.requestId,
  ]));
  const orderId = "o_" + sha256(JSON.stringify(["CP_ORDER_V1", executionId]));
  for (const record of [approval, permit, execution, order]) assert.equal(record.permitId, permitId);
  for (const record of [permit, execution, order]) assert.equal(record.executionId, executionId);
  for (const record of [execution, order, evidence]) assert.equal(record.orderId, orderId);
  assert.equal(order.supplierConfirmation.confirmationId, "c_" + sha256(orderId));
  assert.equal(order.supplierConfirmation.confirmTxId, order.lastTxId);
  assert.equal(execution.consumeTxId, order.createTxId);
  assert.equal(permit.lastTxId, execution.consumeTxId);
  assert.equal(grant.lastTxId, execution.consumeTxId);
});

test("按契约 B2.4 独立复算方案和消费摘要", () => {
  const planHash = sha256(JSON.stringify([
    "CP_PLAN_V1", plan.schemaVersion, plan.taskId, plan.grantId, plan.quoteId, plan.quoteVersion,
    plan.supplierId, plan.productId, plan.quantity, plan.unitPrice, plan.amount,
    plan.deliveryDays, plan.warrantyMonths,
  ]));
  assert.equal(planHash, shared.expected.planHash);
  for (const record of [approval, permit, execution, order]) assert.equal(record.planHash, planHash);
  assert.equal(permit.action, "CREATE_ORDER");
  assert.equal(execution.payloadHash, sha256(JSON.stringify([
    "CP_CONSUME_V1", permit.permitId, planHash, plan.supplierId, plan.amount, permit.action,
  ])));
});

test("原件字节与共享报价和登记值相符，文件摘要与方案摘要分开", () => {
  const quote = shared.quotes.find((item) => item.quoteId === shared.expected.selectedQuoteId);
  assert.ok(quote);
  const bytes = readFileSync(new URL("../fixtures/original/quote.json", import.meta.url));
  assert.equal(bytes.toString("utf8"), JSON.stringify(quote));
  assert.equal(evidence.kind, "QUOTE_SNAPSHOT");
  assert.equal(sha256(bytes), evidence.sha256);
  assert.notEqual(evidence.sha256, order.planHash);
});

test("修改件只改总额且摘要不同，缺件输入确实不存在", () => {
  const bytes = readFileSync(new URL("../fixtures/changed/quote.json", import.meta.url));
  const original = readFileSync(new URL("../fixtures/original/quote.json", import.meta.url), "utf8");
  assert.equal(bytes.toString("utf8"), original.replace('"amount":190000', '"amount":199900'));
  assert.notEqual(sha256(bytes), evidence.sha256);
  assert.throws(() => readFileSync(new URL("../fixtures/missing/quote.json", import.meta.url)), {
    code: "ENOENT",
  });
});

test("快捷输入、执行号和订单号重查同一订单，保留五类历史和模拟标记", () => {
  for (const id of ["EX001", execution.executionId, order.orderId]) {
    const response = mockAuditOrder(id);
    assert.ok(response.ok);
    assert.equal(response.meta.mode, "mock");
    assert.equal(response.data.source.org, "OrgA");
    assert.equal(response.data.source.peerAlias, "mock-orga");
    assert.deepEqual(response.data.order, order);
    assert.deepEqual(response.data.missing, []);
    assert.deepEqual(response.data.history.map((group) => group.id), [
      grant.grantId, approval.approvalId, permit.permitId, execution.executionId, order.orderId,
    ]);
    assert.deepEqual(response.data.history.at(-1)?.items.map((item) => item.value), [
      ledger.previous.order, order,
    ]);
    assert.equal(ledger.previous.order.status, "PendingSupplier");
    assert.equal(ledger.previous.order.supplierConfirmation, null);
    assert.equal(ledger.previous.permit.status, "Active");
    assert.doesNotMatch(JSON.stringify(response), /"VALID"/);
  }
});

test("缺审批时仍能查到订单，同时标明缺少审批对象和历史", () => {
  const response = mockAuditOrder(order.orderId, true);
  assert.ok(response.ok);
  assert.equal(response.data.approval, null);
  assert.deepEqual(response.data.missing, ["Approval", "history:Approval"]);
  assert.ok(response.data.history.every((group) => group.type !== "Approval"));
  assert.deepEqual(response.data.order, order);
});

function runCli(id: string, forceColor = "0") {
  const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  return spawnSync(process.execPath, ["--import", "tsx", entry, id], {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: undefined, FORCE_COLOR: forceColor },
  });
}

test("新进程从入口读出 EX001 的金额、供应商、状态和参考摘要", () => {
  for (const forceColor of ["0", "1"]) {
    const result = runCli("EX001", forceColor);
    assert.equal(result.status, 0, result.stderr);
    const output = stripVTControlCharacters(result.stdout);
    assert.match(output, /^采购金额 190000 分 \(1900\.00 元\)$/m);
    for (const field of ["mock", "supplier_01", "Consumed", "Confirmed", evidence.sha256]) {
      assert.ok(output.includes(field), field);
    }
  }
});

test("不存在的编号返回 NOT_FOUND 和非零退出码，不显示其他订单", () => {
  const result = runCli("EX999");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /NOT_FOUND/);
  assert.equal(result.stdout, "");
});
