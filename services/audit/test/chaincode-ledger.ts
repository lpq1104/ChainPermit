// 只在链码测试账本执行写操作。审计端与生产环境使用相同的九个只读方法。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { type AuditPeer, queries } from "../src/contract.ts";
import { translateGatewayError } from "../src/orga.ts";
import { AuditReader } from "../src/reader.ts";

const require = createRequire(import.meta.url);
const { Ledger, grant, approval, cp, fixture, who } = require("../../../chaincode/test/ledger.cjs");
export const supplierIdentity: string = who("supplier").canonicalIdentity;
export const raw = readFileSync(new URL("../fixtures/original/quote.json", import.meta.url));
export const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function chaincodeLedger() {
  const ledger = new Ledger();
  const calls: string[] = [];
  const peer: AuditPeer = {
    peerAlias: "test-chaincode-memory",
    async evaluate(method, args) {
      calls.push(method);
      assert.ok(queries.includes(method));
      try {
        return await ledger.call(method, args, "auditor");
      } catch (error) {
        throw translateGatewayError(error);
      }
    },
    close() {},
  };
  const reader = new AuditReader(peer);

  // 第二笔订单沿用同一供应商，独立编号、审批、授权和预算，避免单订单测试掩盖串单。
  async function issue(suffix = "") {
    const grantId = grant.grantId + suffix;
    const taskId = grant.taskId + suffix;
    const approvalId = approval.approvalId + suffix;
    const planSnapshot = { ...approval.planSnapshot, taskId, grantId };
    const planHash = cp.planHash(planSnapshot);
    await ledger.call("CreateGrant", { ...grant, taskId, grantId }, "supervisor");
    await ledger.call("ApprovePlan", { approvalId, grantId, planSnapshot, planHash }, "supervisor");
    const { permitId } = await ledger.call("IssuePermit", { approvalId }, "supervisor");
    const requestId = fixture.ids.requestId + suffix;
    const executionId = cp.executionId(grant.agentIdentity, requestId);
    const orderId = cp.orderId(executionId);
    const input = { requestId, permitId, planSnapshot, planHash, supplierId: planSnapshot.supplierId,
      amount: planSnapshot.amount, action: "CREATE_ORDER" };
    const confirmation = { orderId, confirmationId: cp.confirmationId(orderId) };
    const entry = { orderId, evidenceId: "quote" + suffix, kind: "QUOTE_SNAPSHOT", sha256: sha(raw) };
    return {
      grantId, approvalId, permitId, orderId, executionId, input, confirmation, entry,
      consume: (change = {}) => ledger.call("ConsumePermitAndCreateOrder", { ...input, ...change }, "agent"),
      confirm: () => ledger.call("ConfirmOrder", confirmation, "supplier"),
    };
  }
  return { ledger, reader, peer, calls, issue };
}
