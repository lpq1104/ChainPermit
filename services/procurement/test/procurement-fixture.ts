import { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { gatewayFixture } from "./gateway-fixture.js";
import { buildApp } from "../src/app.js";
import type {
  Grant,
  Approval,
  Permit,
  PlanInput,
  Quote,
  TaskInput,
} from "../src/domain/inputs.js";
import type { EvidenceInput } from "../src/domain/evidence.js";

export async function setup(t: TestContext) {
  const f = await gatewayFixture(t);
  const registry = JSON.parse(readFileSync(f.registryPath, "utf8")) as {
    identities: unknown[];
  };
  registry.identities.push({
    alias: "orgs-supplier",
    org: "orgs",
    mspId: "OrgSMSP",
    role: "supplier",
    supplierId: "supplier_01",
  });
  writeFileSync(f.registryPath, JSON.stringify(registry));
  const shared = JSON.parse(
    readFileSync(resolve("../../shared/fixtures/procurement-v1.json"), "utf8"),
  ) as {
    task: TaskInput;
    planSnapshot: PlanInput["planSnapshot"];
    expected: { planHash: string };
    quotes: Quote[];
  };
  const supplier = createServer((request, response) => {
    assert.equal(
      request.headers.authorization,
      "Bearer " + f.sessions[1]!.token,
    );
    const url = new URL(request.url!, "http://localhost");
    const quote = shared.quotes.find(
      (q) =>
        url.pathname.endsWith("/" + q.quoteId) &&
        url.searchParams.get("version") === q.quoteVersion,
    );
    response.writeHead(quote ? 200 : 404, {
      "content-type": "application/json",
    });
    response.end(JSON.stringify({ ok: true, data: quote }));
  });
  supplier.listen(0, "127.0.0.1");
  await once(supplier, "listening");
  const address = supplier.address();
  assert.ok(address && typeof address === "object");
  f.config.supplierBaseUrl = `http://127.0.0.1:${address.port}`;
  f.config.supplierAgentToken = f.sessions[1]!.token;
  let grant: Grant | undefined;
  const approvals = new Map<string, Approval>();
  const permits = new Map<string, Permit>();
  const evidence = new Map<
    string,
    EvidenceInput & {
      schemaVersion: 1;
      registrantIdentity: string;
      createTxId: string;
    }
  >();
  const pairs = new Map<
    string,
    { execution: Record<string, unknown>; order: Record<string, unknown> }
  >();
  const drafts = new Map<string, () => void>();
  f.state.query = (method, input) => {
    if (method === "QueryGrant" && grant && grant.grantId === input.grantId)
      return grant;
    if (method === "QueryApproval" && approvals.has(String(input.approvalId)))
      return approvals.get(String(input.approvalId));
    if (method === "QueryPermit" && permits.has(String(input.permitId)))
      return permits.get(String(input.permitId));
    if (method === "QueryEvidence" && evidence.has(String(input.evidenceId)))
      return evidence.get(String(input.evidenceId));
    for (const pair of pairs.values()) {
      if (
        (method === "QueryExecution" &&
          pair.execution.requestId === input.requestId) ||
        (method === "QueryExecutionById" &&
          pair.execution.executionId === input.executionId)
      )
        return pair;
      if (method === "QueryOrder" && pair.order.orderId === input.orderId)
        return pair.order;
    }
    throw new Error("CP_ERROR:NOT_FOUND:not found");
  };
  f.state.onEndorse = (method, input, txId, identity) => {
    if (method === "RegisterEvidence") {
      const old = evidence.get(String(input.evidenceId));
      if (
        old &&
        (old.orderId !== input.orderId ||
          old.kind !== input.kind ||
          old.sha256 !== input.sha256 ||
          old.registrantIdentity !== identity)
      )
        throw new Error("CP_ERROR:IDEMPOTENCY_CONFLICT:evidence changed");
      const record = old ?? {
        ...(input as EvidenceInput),
        schemaVersion: 1 as const,
        registrantIdentity: identity,
        createTxId: txId,
      };
      drafts.set(txId, () => evidence.set(record.evidenceId, record));
      f.state.result = record;
      return;
    }
    if (method === "ConsumePermitAndCreateOrder") {
      const key = identity + ":" + String(input.requestId);
      const old = pairs.get(key);
      const p = permits.get(String(input.permitId))!;
      if (old) {
        f.state.result = { ...old, permit: p, grant };
        drafts.set(txId, () => {});
        return;
      }
      if (p.status === "Consumed")
        throw new Error("CP_ERROR:PERMIT_CONSUMED:used");
      if (p.status === "Revoked")
        throw new Error("CP_ERROR:PERMIT_REVOKED:revoked");
      if (grant!.status === "Revoked")
        throw new Error("CP_ERROR:GRANT_REVOKED:revoked");
      const hash = (...args: unknown[]) =>
        createHash("sha256").update(JSON.stringify(args)).digest("hex");
      const executionId = "e_" + hash("CP_EXEC_V1", identity, input.requestId);
      const orderId = "o_" + hash("CP_ORDER_V1", executionId);
      const execution = {
        schemaVersion: 1,
        executionId,
        orderId,
        requestId: input.requestId,
        callerIdentity: identity,
        payloadHash: hash(
          "CP_CONSUME_V1",
          p.permitId,
          p.planHash,
          p.supplierId,
          p.amount,
          p.action,
        ),
        permitId: p.permitId,
        grantId: p.grantId,
        approvalId: p.approvalId,
        planHash: p.planHash,
        createTxId: txId,
        consumeTxId: txId,
      };
      const order = {
        schemaVersion: 1,
        orderId,
        executionId,
        permitId: p.permitId,
        supplierId: p.supplierId,
        planSnapshot: input.planSnapshot,
        planHash: p.planHash,
        amount: p.amount,
        createTxId: txId,
        supplierConfirmation: null,
        status: "PendingSupplier",
      };
      const consumed: Permit = {
        ...p,
        executionId,
        status: "Consumed",
        lastTxId: txId,
      };
      const updatedGrant: Grant = {
        ...grant!,
        budgetUsed: grant!.budgetUsed + p.amount,
        lastTxId: txId,
      };
      drafts.set(txId, () => {
        grant = updatedGrant;
        permits.set(p.permitId, consumed);
        pairs.set(key, { execution, order });
      });
      f.state.result = {
        execution,
        order,
        permit: consumed,
        grant: updatedGrant,
      };
      return;
    }
    if (method === "ApprovePlan") {
      const snapshot = input.planSnapshot as PlanInput["planSnapshot"];
      const approval = {
        ...input,
        schemaVersion: 1,
        supplierId: snapshot.supplierId,
        amount: snapshot.amount,
        approverIdentity: identity,
        permitId: "",
        status: "Approved",
        createTxId: txId,
      } as Approval;
      drafts.set(txId, () => approvals.set(approval.approvalId, approval));
      f.state.result = approval;
      return;
    }
    if (method === "IssuePermit") {
      const approval = approvals.get(String(input.approvalId))!;
      const permitId =
        "p_" +
        createHash("sha256")
          .update(JSON.stringify(["CP_PERMIT_V1", approval.approvalId]))
          .digest("hex");
      const permit: Permit = {
        schemaVersion: 1,
        permitId,
        approvalId: approval.approvalId,
        grantId: approval.grantId,
        planHash: approval.planHash,
        supplierId: approval.supplierId,
        amount: approval.amount,
        action: "CREATE_ORDER",
        agentIdentity: grant!.agentIdentity,
        executionId: "",
        status: "Active",
        createTxId: txId,
      };
      drafts.set(txId, () => {
        permits.set(permitId, permit);
        approvals.set(approval.approvalId, {
          ...approval,
          permitId,
          lastTxId: txId,
        });
      });
      f.state.result = permit;
      return;
    }
    if (method === "RevokePermit") {
      const permit = {
        ...permits.get(String(input.permitId))!,
        status: "Revoked",
        lastTxId: txId,
      } as Permit;
      drafts.set(txId, () => permits.set(permit.permitId, permit));
      f.state.result = permit;
      return;
    }
    const draft =
      method === "CreateGrant"
        ? ({
            ...input,
            schemaVersion: 1,
            principalId: identity,
            budgetUsed: 0,
            status: "Active",
            createTxId: txId,
          } as Grant)
        : ({ ...grant!, status: "Revoked", lastTxId: txId } as Grant);
    drafts.set(txId, () => {
      grant = draft;
    });
    f.state.result = draft;
  };
  f.state.onSubmit = (txId) => {
    if (f.state.code === 0) drafts.get(txId)?.();
  };
  let service = await buildApp(f.config);
  t.after(async () => {
    await service.app.close();
    supplier.closeAllConnections();
    await new Promise<void>((done) => supplier.close(() => done()));
    f.cleanup();
  });
  const headers = (index: number) => ({
    authorization: "Bearer " + f.sessions[index]!.token,
  });
  async function restart() {
    await service.app.close();
    service = await buildApp(f.config);
  }
  const input = {
    grantId: shared.task.grantId,
    taskId: shared.task.taskId,
    agentIdentity: f.sessions[1]!.canonicalIdentity,
    allowedSuppliers: ["supplier_01"],
    allowedActions: ["CREATE_ORDER"],
    budgetLimit: shared.task.budgetLimit,
    policyVersion: "v1",
  };
  const task = await service.app.inject({
    method: "POST",
    url: "/api/v1/tasks",
    headers: headers(0),
    payload: shared.task,
  });
  assert.equal(task.statusCode, 200);
  const create = (payload = input) =>
    service.app.inject({
      method: "POST",
      url: "/api/v1/grants",
      headers: headers(0),
      payload,
    });
  return {
    ...f,
    shared,
    input,
    create,
    headers,
    restart,
    service: () => service,
  };
}

export async function authorized(t: TestContext) {
  const f = await setup(t);
  assert.equal((await f.create()).statusCode, 200);
  const plan = {
    planId: "execute_plan",
    planSnapshot: f.shared.planSnapshot,
    planHash: f.shared.expected.planHash,
    rationale: "C",
    quoteRefs: [{ quoteId: "quote_C", quoteVersion: "v1" }],
  };
  const post = (url: string, payload: Record<string, unknown>, role = 0) =>
    f
      .service()
      .app.inject({ method: "POST", url, payload, headers: f.headers(role) });
  assert.equal((await post("/api/v1/plans", plan, 1)).statusCode, 200);
  assert.equal(
    (
      await post("/api/v1/approvals", {
        approvalId: "execute_approval",
        planId: plan.planId,
      })
    ).statusCode,
    200,
  );
  const issued = await post("/api/v1/approvals/execute_approval/permit", {});
  assert.equal(issued.statusCode, 200);
  const input = {
    requestId: "execute_request",
    permitId: issued.json().data.permitId as string,
    planSnapshot: plan.planSnapshot,
    planHash: plan.planHash,
    supplierId: plan.planSnapshot.supplierId,
    amount: plan.planSnapshot.amount,
    action: "CREATE_ORDER",
  };
  const consume = (payload = input, role = 1) =>
    post("/api/v1/executions", payload, role);
  return { ...f, input, consume, post };
}
