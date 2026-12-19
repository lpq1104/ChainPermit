// 直连 7 号 HTTP 服务的浏览器验收。--sample 只替换账本，真实模式不回退样例。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { auditSchema, id } from "../src/contract.ts";
import { confirmedTrace } from "../src/confirmed.ts";
import { withAuditPage } from "./web-session.mjs";

const prefix = "/api/v1/audit";
const verify = prefix + "/verify-evidence";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const limit = 5 * 1024 * 1024;
const resultFields = `Object.fromEntries([...document.querySelectorAll(".section-block dl.kv dt")].map(
  k => [k.textContent.trim(), k.nextElementSibling.textContent.trim()]))`;

export async function checkOrderView(ui, orderId, reload = false) {
  const path = prefix + "/orders/" + orderId;
  const data = auditSchema.parse(await ui.get(path));
  assert.ok(confirmedTrace(data), "订单未确认或历史不完整");
  assert.equal(data.order.orderId, orderId);
  assert.equal(data.source.peerAlias === "mock-orga", ui.mode === "mock");
  const index = ui.calls.length;
  if (!reload) await ui.input("auditOrderId", orderId);
  await ui.submit(reload ? ui.reload : "查询关联", path);
  await ui.until(() => ui.calls.slice(index).some(c =>
    c.method === "GET" && c.path === path + "/evidence" && c.status === 200), "订单对应的证据清单");
  await ui.until(() => ui.ev('!!document.querySelector("[name=auditEvidenceId]")?.value'), "加载登记编号");
  const fields = await ui.ev(resultFields);
  assert.equal(fields.orderId, orderId);
  assert.equal(fields.supplierId, data.order.supplierId);
  assert.equal(fields["金额"], (data.order.amount / 100).toFixed(2) + " 元（" + data.order.amount + " 分）");
  assert.ok(await ui.visible("已确认接单"));
  assert.equal(fields["组织"], "OrgA");
  assert.equal(fields.peer, data.source.peerAlias);
  assert.ok(Number.isFinite(Date.parse(fields["查询时间"])));
  const history = await ui.ev('[...document.querySelectorAll(".todo-list li")].map(e => e.textContent.trim())');
  assert.equal(history.length, 5);
  for (const group of data.history) {
    assert.ok(history.includes([group.type, group.id, group.items.length + " 条"].join(" · ")), group.type);
    if (group.type !== "Order") assert.ok(fields[group.type].startsWith(group.id + "（"));
  }
  assert.ok(!ui.calls.slice(index).some(c => c.method === "POST"), "查询和刷新不得重复提交");
  return data;
}

export async function checkFileView(ui, evidenceId, expectedHash, actualHash, reason) {
  await ui.input("auditEvidenceId", evidenceId);
  const index = ui.calls.length;
  await ui.submit("核验文件", verify);
  const label = reason ? "缺失" : expectedHash === actualHash ? "摘要一致" : "摘要不一致";
  await ui.until(() => ui.ev(`[...document.querySelectorAll(".section-head")].some(h =>
    h.querySelector("h3")?.textContent === "核验结果" && h.querySelector(".badge")?.innerText.trim() === ${JSON.stringify(label)})`), label);
  const fields = await ui.ev(resultFields);
  assert.equal(fields.evidenceId, evidenceId);
  assert.equal(fields.expectedHash, expectedHash ?? "—");
  assert.equal(fields.actualHash, actualHash ?? "—");
  assert.equal(fields["原因"], reason);
  assert.equal(ui.calls.slice(index).filter(c => c.method === "POST").length, 1);
}

// 单独记录前端显示问题，便于 8 号在修复后用 --strict-ui 复验。
async function checkListView(ui, items, issues) {
  const labels = await ui.ev(`[...document.querySelectorAll(".card > dl.kv > div")]
    .map(row => [row.querySelector("dt").textContent, row.querySelector("dd").textContent])`);
  const kinds = new Set(items.map(x => x.kind));
  const displayed = labels.filter(([kind]) => kinds.has(kind));
  assert.equal(displayed.length, items.length);
  for (const item of items) {
    const expected = item.result === "REGISTERED"
      ? ["已登记", item.evidenceId, item.expectedHash.slice(0, 12)]
      : ["缺失", item.reason];
    assert.equal(displayed.filter(([kind, text]) =>
      kind === item.kind && expected.every(value => text.includes(value))).length, 1, item.kind);
  }
  const label = await ui.ev('document.querySelector(".card-head span.hint-inline")?.textContent.trim()');
  if (!label?.startsWith(kinds.size + " 类证据")) issues.push("EVIDENCE_KIND_COUNT");
}

export async function verifyPage(ui, { orderId, evidenceId, file, output }) {
  const uiIssues = [];
  const checkCleared = async code => {
    if ((await ui.ev(resultFields)).actualHash !== undefined) uiIssues.push(code);
  };
  const show = async name => {
    if (output) await ui.capture(join(output, name + ".png"));
  };
  const fileStat = await stat(file);
  assert.ok(fileStat.isFile() && fileStat.size <= limit, "请提供不超过 5 MiB 的已登记原件");
  const original = await readFile(file);
  const changed = original.length ? Buffer.from(original) : Buffer.alloc(1);
  changed[0] ^= 1;
  const modified = join(ui.dir, "changed.bin");
  const tooBig = join(ui.dir, "too-big.bin");
  await writeFile(modified, changed);
  await writeFile(tooBig, Buffer.alloc(limit + 1));
  const expected = hash(original);
  const listPath = prefix + "/orders/" + orderId + "/evidence";
  const list = await ui.get(listPath);
  assert.equal(list.orderId, orderId);
  const rows = list.items.filter(x => x.result === "REGISTERED" && x.evidenceId === evidenceId);
  assert.equal(rows.length, 1, "本订单未唯一登记该材料");
  assert.equal(rows[0].expectedHash, expected, "原件摘要不符合登记");
  const info = await checkOrderView(ui, orderId);
  assert.equal(list.source.peerAlias, info.source.peerAlias);
  await checkListView(ui, list.items, uiIssues);
  await ui.submit("刷新证据清单", listPath);
  await ui.submit("检查服务健康", "/health");
  const status = ui.mode === "real" ? "UP" : "NOT_CONFIGURED";
  await ui.until(() => ui.ev(`[...document.querySelectorAll(".kv dd")].some(e => e.innerText.trim() === "${status}")`), status);
  const key = await ui.ev(`[...document.querySelectorAll(".kv dd")].find(e =>
    e.innerText.trim() === "${status}").previousElementSibling.innerText.trim()`);
  if (key !== "依赖 fabric") uiIssues.push("FABRIC_LABEL");
  await ui.select(file);
  await checkFileView(ui, evidenceId, expected, expected);
  await show("01-match");
  await ui.select(modified);
  await checkCleared("STALE_AFTER_FILE");
  await checkFileView(ui, evidenceId, expected, hash(changed));
  await show("02-mismatch");
  await ui.omit(true);
  await checkCleared("STALE_AFTER_OMIT");
  await checkFileView(ui, evidenceId, expected, undefined, "CONTENT_NOT_PROVIDED");
  await show("03-missing");
  await ui.omit(false);
  const unknown = randomUUID();
  await checkFileView(ui, unknown, undefined, hash(changed), "EVIDENCE_NOT_REGISTERED");
  await ui.input("auditEvidenceId", evidenceId);
  await checkCleared("STALE_AFTER_ID");
  await ui.input("auditEvidenceContent", "");
  await checkFileView(ui, evidenceId, expected, hash(Buffer.alloc(0)));

  const count = ui.calls.filter(c => c.method === "POST").length;
  await ui.input("auditEvidenceContent", "!invalid");
  await checkCleared("STALE_AFTER_TEXT");
  await ui.click("核验文件");
  await ui.until(() => ui.visible("INVALID_ARGUMENT"), "坏 Base64");
  await ui.select(tooBig);
  await ui.until(() => ui.visible("PAYLOAD_TOO_LARGE"), "文件超限");
  assert.equal(ui.calls.filter(c => c.method === "POST").length, count);
  await checkOrderView(ui, orderId, true);
  assert.equal((await ui.ev(resultFields)).actualHash, undefined, "刷新后仍有旧文件结论");
  await ui.select(file);
  await checkFileView(ui, evidenceId, expected, expected);
  assert.deepEqual((await ui.get(listPath)).items, list.items);
  return {
    formal: false, mode: ui.mode, orderId, evidenceId, peer: info.source.peerAlias, amount: info.order.amount,
    history: Object.fromEntries(info.history.map(g => [g.type, g.items.length])),
    sha256: expected, changedSha256: hash(changed), health: status,
    original: "MATCH", modified: "MISMATCH", omitted: "CONTENT_NOT_PROVIDED", unknown: "EVIDENCE_NOT_REGISTERED",
    emptySha256: hash(Buffer.alloc(0)), invalidRequestsSent: 0, refreshedOriginal: "MATCH", uiIssues,
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { sample: { type: "boolean" }, capture: { type: "boolean" }, "strict-ui": { type: "boolean" } },
  });
  let orderId, evidenceId, file;
  if (values.sample) {
    assert.equal(positionals.length, 0);
    const example = JSON.parse(await readFile("fixtures/ledger.json", "utf8"));
    ({ orderId, evidenceId } = example.evidence);
    file = resolve("fixtures/original/quote.json");
  } else {
    [orderId, evidenceId, file] = z.tuple([id, id, z.string().min(1)]).parse(positionals);
    file = resolve(file);
  }
  const output = values.capture ? resolve("output", "web-" + randomUUID()) : undefined;
  if (output) await mkdir(output, { recursive: true });
  const summary = await withAuditPage(values.sample ? "mock" : "real",
    ui => verifyPage(ui, { orderId, evidenceId, file, output }));
  console.log("WEB_AUDIT_CORE_OK", JSON.stringify(summary));
  if (output) console.log("截图目录", output);
  if (summary.uiIssues.length) {
    console.error("WEB_UI_ISSUES", summary.uiIssues.join(", "));
    if (values["strict-ui"]) process.exitCode = 1;
  } else console.log("WEB_UI_OK");
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  // 禁止把浏览器响应、原件字节或认证头打印到终端。
  const where = error.stack?.split("\n").find(line => /(?:check-web|web-session)\.mjs:\d+/.test(line));
  console.error("WEB_AUDIT_FAILED", error.code ?? error.name, where?.trim() ?? "核对参数、前端依赖、OrgA 身份及订单");
  process.exitCode = 1;
});
