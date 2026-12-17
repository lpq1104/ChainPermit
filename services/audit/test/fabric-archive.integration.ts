import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readArchive, verifyArchive } from "./archive.ts";

function dir(round: number) {
  const batch = String(round).padStart(2, "0");
  return fileURLToPath(new URL(`../../../artifacts/prerun-${batch}/CP-LOOP-001/p${round}-loop-01/`, import.meta.url));
}

test("两轮真实闭环归档各有五笔有效写入、九条历史，订单不同", () => {
  const ids = new Set<string>();
  for (const round of [6, 9]) {
    const result = verifyArchive(readArchive(dir(round)));
    assert.equal(result.transactions, 5);
    assert.equal(result.revisions, 9);
    ids.add(result.orderId);
  }
  assert.equal(ids.size, 2);
});

test("不能把两个成功轮次拼接，不能用通过标记掩盖交易、历史或重试差异", () => {
  const a = readArchive(dir(6));
  assert.throws(() => verifyArchive({ ...a, result: readArchive(dir(9)).result }));
  const copy = () => JSON.parse(JSON.stringify(a.calls));
  const status = copy();
  status.consume.json.transaction.status = "UNKNOWN";
  const retry = copy();
  retry.replay.json.data.grant.budgetUsed++;
  const history = copy();
  const group = history.audit.json.data.history.find((g: { type: string }) => g.type === "Order");
  group.items.find((v: { value: { status: string } }) => v.value.status === "PendingSupplier").value.amount++;
  const source = copy();
  source.audit.json.data.source.peerAlias = "mock-orga";
  for (const calls of [status, retry, history, source]) assert.throws(() => verifyArchive({ ...a, calls }));
  assert.throws(() => verifyArchive({ ...a, checks: [] }));
});

test("拒收健康检查中断或审计返回 401 的三轮失败归档", () => {
  for (const round of [10, 11, 12]) {
    const calls = JSON.parse(readFileSync(join(dir(round), "response.json"), "utf8"));
    if (round === 10) assert.equal(calls.health_audit, undefined);
    else assert.equal(calls.audit.status, 401);
    assert.throws(() => readArchive(dir(round)), /FAILED_RUN/);
    assert.throws(() => verifyArchive({ ...readArchive(dir(6)), calls }));
  }
});
