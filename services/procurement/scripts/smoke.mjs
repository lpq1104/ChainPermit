import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { client } from "./client.mjs";
import { planDigest } from "../dist/src/domain/inputs.js";

export async function smoke(prefix, env = process.env) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(prefix ?? ""))
    throw new Error("SMOKE_PREFIX_REQUIRED");
  const api = client(env);
  const health = await api.request("supervisor", "GET", "/health");
  if (
    api.config.mode !== "real" ||
    health.status !== 200 ||
    health.body.data?.mode !== "real" ||
    health.body.data?.dependencies?.fabric?.status !== "UP"
  )
    throw new Error("SMOKE_REQUIRES_REAL_HEALTHY_GATEWAY");
  const directory = resolve("data/smoke");
  mkdirSync(directory, { recursive: true });
  const path = resolve(directory, prefix + ".json");
  let journal;
  try {
    journal = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("SMOKE_JOURNAL_INVALID");
    const template = JSON.parse(
      readFileSync(
        new URL("../fixtures/smoke-input.example.json", import.meta.url),
        "utf8",
      ),
    );
    const task = {
      ...template.task,
      taskId: prefix + "_task",
      grantId: prefix + "_grant",
    };
    const planSnapshot = {
      schemaVersion: 1,
      taskId: task.taskId,
      grantId: task.grantId,
      ...template.quote,
    };
    journal = {
      schemaVersion: 1,
      prefix,
      base: api.base,
      supervisorIdentity: api.sessions.get("supervisor").canonicalIdentity,
      agentIdentity: api.sessions.get("agent").canonicalIdentity,
      startedAt: new Date().toISOString(),
      task,
      planSnapshot,
      planHash: planDigest(planSnapshot),
      events: [],
      completed: false,
    };
    writeFileSync(path, JSON.stringify(journal, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
  }
  if (
    journal.schemaVersion !== 1 ||
    journal.prefix !== prefix ||
    journal.base !== api.base ||
    journal.agentIdentity !== api.sessions.get("agent").canonicalIdentity ||
    journal.supervisorIdentity !==
      api.sessions.get("supervisor").canonicalIdentity ||
    journal.planHash !== planDigest(journal.planSnapshot)
  )
    throw new Error("SMOKE_JOURNAL_SCOPE_MISMATCH");
  function save() {
    const temp = path + ".tmp";
    writeFileSync(temp, JSON.stringify(journal, null, 2), { mode: 0o600 });
    renameSync(temp, path);
  }
  async function call(name, role, method, url, payload, ledgerWrite = false) {
    const result = await api.request(role, method, url, payload);
    const b = result.body;
    journal.events.push({
      name,
      at: new Date().toISOString(),
      status: result.status,
      operationId: b.operationId ?? b.recovery?.operationId,
      transaction: b.transaction,
      errorCode: b.error?.code,
    });
    save();
    if (result.status === 202) throw new Error("SMOKE_PENDING_REUSE_PREFIX");
    if (
      result.status !== 200 ||
      b.ok !== true ||
      b.meta?.mode === "mock" ||
      (ledgerWrite &&
        b.transaction?.status !== "VALID" &&
        !(
          b.replayed === true &&
          typeof b.originalTxId === "string" &&
          b.originalTxId
        ))
    )
      throw new Error("SMOKE_FAILED_" + name);
    return b.data;
  }
  const check = (condition, name) => {
    if (!condition) throw new Error("SMOKE_CHECK_" + name);
  };
  const task = journal.task;
  const snapshot = journal.planSnapshot;
  const get = (name, role, url) => call(name, role, "GET", "/api/v1" + url);
  const post = (name, role, url, payload, ledgerWrite = false) =>
    call(name, role, "POST", "/api/v1" + url, payload, ledgerWrite);
  await post("task", "supervisor", "/tasks", task);
  await post(
    "grant",
    "supervisor",
    "/grants",
    {
      grantId: task.grantId,
      taskId: task.taskId,
      agentIdentity: journal.agentIdentity,
      allowedSuppliers: [snapshot.supplierId],
      allowedActions: ["CREATE_ORDER"],
      budgetLimit: task.budgetLimit,
      policyVersion: "v1",
    },
    true,
  );
  await post("plan", "agent", "/plans", {
    planId: prefix + "_plan",
    planSnapshot: snapshot,
    planHash: journal.planHash,
    rationale: "Non-AI delivery smoke: fixed quote C.",
    quoteRefs: [
      { quoteId: snapshot.quoteId, quoteVersion: snapshot.quoteVersion },
    ],
  });
  await post(
    "approval",
    "supervisor",
    "/approvals",
    { approvalId: prefix + "_approval", planId: prefix + "_plan" },
    true,
  );
  const permit = await post(
    "issue",
    "supervisor",
    `/approvals/${prefix}_approval/permit`,
    {},
    true,
  );
  const again = await post(
    "issue_replay",
    "supervisor",
    `/approvals/${prefix}_approval/permit`,
    {},
    true,
  );
  check(again.permitId === permit.permitId, "PERMIT_REPLAY");
  const input = {
    requestId: prefix + "_request",
    permitId: permit.permitId,
    planSnapshot: snapshot,
    planHash: journal.planHash,
    supplierId: snapshot.supplierId,
    amount: snapshot.amount,
    action: "CREATE_ORDER",
  };
  const consumed = await post("consume", "agent", "/executions", input, true);
  const replayed = await post(
    "consume_replay",
    "agent",
    "/executions",
    input,
    true,
  );
  const recovered = await get(
    "execution_by_request",
    "agent",
    `/executions/by-request/${input.requestId}`,
  );
  const orderId = consumed.order.orderId;
  check(
    replayed.order.orderId === orderId &&
      replayed.execution.executionId === consumed.execution.executionId &&
      recovered.execution.executionId === consumed.execution.executionId,
    "EXECUTION_REPLAY",
  );
  const grant = await get(
    "grant_final",
    "supervisor",
    `/grants/${task.grantId}`,
  );
  const used = await get(
    "permit_final",
    "agent",
    `/permits/${permit.permitId}`,
  );
  const order = await get("order_final", "supervisor", `/orders/${orderId}`);
  check(
    grant.budgetUsed === snapshot.amount &&
      used.status === "Consumed" &&
      used.executionId === consumed.execution.executionId,
    "BUDGET_PERMIT",
  );
  check(
    order.orderId === orderId &&
      order.amount === snapshot.amount &&
      order.planHash === journal.planHash &&
      ["PendingSupplier", "Confirmed"].includes(order.status),
    "ORDER",
  );
  // Evidence is fixed and contains no credentials or environment configuration.
  const bytes = Buffer.from(
    JSON.stringify({
      runPrefix: prefix,
      requestId: input.requestId,
      orderId,
      amount: snapshot.amount,
    }) + "\n",
    "utf8",
  );
  const evidenceId = prefix + "_evidence";
  await post(
    "evidence",
    "supervisor",
    `/orders/${orderId}/evidence`,
    {
      evidenceId,
      kind: "EXECUTION_LOG",
      contentBase64: bytes.toString("base64"),
    },
    true,
  );
  for (const role of ["supervisor", "agent"]) {
    const content = await get(
      "download_" + role,
      role,
      `/evidence/${evidenceId}/content`,
    );
    check(
      content.contentBase64 === bytes.toString("base64") &&
        content.sha256 === createHash("sha256").update(bytes).digest("hex"),
      "EVIDENCE",
    );
  }
  journal.completed = true;
  journal.completedAt = new Date().toISOString();
  journal.result = {
    orderId,
    executionId: consumed.execution.executionId,
    permitId: permit.permitId,
    requestId: input.requestId,
    evidenceId,
    budgetUsed: grant.budgetUsed,
    orderStatus: order.status,
    supplierConfirmation: "NOT_TESTED",
    orgAAudit: "NOT_TESTED",
  };
  save();
  return { status: "PROCUREMENT_SMOKE_OK", journal: path, ...journal.result };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    if (process.argv.length !== 3) throw new Error("SMOKE_PREFIX_REQUIRED");
    console.info(JSON.stringify(await smoke(process.argv[2]), null, 2));
  } catch (error) {
    console.error(
      error.message.startsWith("SMOKE_") || error.message.startsWith("CLIENT_")
        ? error.message
        : "SMOKE_CONFIGURATION_OR_STORAGE_FAILED",
    );
    process.exitCode = error.message === "SMOKE_PENDING_REUSE_PREFIX" ? 2 : 1;
  }
}
