// 输入隔离：每轮用新 runPrefix 替换 fixture 的全部业务ID及其引用，再重算摘要。
// 规则见 docs/development-handoff.md §6 与 §8：禁止复用编号续跑，禁止清库绕过。
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { planHash } from './hash.js';

// shared/fixtures/procurement-v1.json 自带的前缀；凡是它出现在待发送输入里都说明替换漏了。
export const FIXTURE_PREFIX = 'demo01';

// 业务ID：1—96字符 ASCII 字母数字、下划线、短横线（契约 A1/B1）。
const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

export function assertPrefix(prefix) {
  if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) {
    throw new Error(`runPrefix 非法: ${String(prefix)}；应为1—32字符 ASCII 字母数字/_/- 且以字母数字开头`);
  }
}

// 每轮一套新ID。taskId/grantId 在一轮内固定；多方案场景用 makeIterationIds，不要给整轮加后缀，
// 否则会被误当成另一个任务，破坏“同一Grant下多凭证”的对照条件。
export function makeRunIds(prefix) {
  assertPrefix(prefix);
  const part = (name) => `${prefix}_${name}`;
  return {
    taskId: part('task'),
    grantId: part('grant'),
    planId: part('plan'),
    approvalId: part('approval'),
    requestId: part('request'),
  };
}

// 同一任务/授权下需要多组“方案-审批-凭证”时（预算并发每轮3个已审批凭证、一Plan多approvalId冲突）
// 只用序号区分 planId/approvalId/requestId，taskId 与 grantId 必须保持不变。
export function makeIterationIds(prefix, index) {
  assertPrefix(prefix);
  if (!Number.isSafeInteger(index) || index < 1 || index > 50) {
    throw new Error(`序号非法: ${index}；应为1—50的整数`);
  }
  return {
    planId: `${prefix}_plan_i${index}`,
    approvalId: `${prefix}_approval_i${index}`,
    requestId: `${prefix}_request_i${index}`,
  };
}

// 契约 handoff §8：同凭证并发由同一绑定agent同时发出10个不同requestId，重复10轮。
export function makeConcurrentRequestIds(prefix, count = 10) {
  assertPrefix(prefix);
  if (!Number.isSafeInteger(count) || count < 1 || count > 50) {
    throw new Error(`并发请求数非法: ${count}`);
  }
  return Array.from({ length: count }, (_, index) => `${prefix}_request_${index + 1}`);
}

// 把 fixture 换成某轮的最终输入：Task 与 PlanSnapshot 内的 taskId/grantId 必须同步替换，
// 报价保持 supplier_01 的固定 A—D（契约 A5：四档报价属于同一供应商，不代表四个机构）。
export function buildRound(fixture, prefix) {
  const ids = makeRunIds(prefix);
  const task = {
    ...fixture.task,
    taskId: ids.taskId,
    grantId: ids.grantId,
  };
  const planSnapshot = {
    ...fixture.planSnapshot,
    taskId: ids.taskId,
    grantId: ids.grantId,
  };
  const round = {
    runPrefix: prefix,
    ids,
    task,
    planSnapshot,
    quotes: fixture.quotes.map((quote) => ({ ...quote })),
    expected: {
      selectedQuoteId: fixture.expected.selectedQuoteId,
      planHash: planHash(planSnapshot),
      budgetUsedAfterConsume: fixture.expected.budgetUsedAfterConsume,
      effectiveOrderCount: fixture.expected.effectiveOrderCount,
      supplierBusinessCount: fixture.expected.supplierBusinessCount,
    },
  };
  assertNoFixtureLeftovers(round);
  return round;
}

// 递归找出仍然残留 demo01 的字符串值，返回路径列表；空数组表示隔离干净。
export function findFixtureLeftovers(value, path = '$', hits = []) {
  if (typeof value === 'string') {
    if (value.includes(FIXTURE_PREFIX)) hits.push(path);
    return hits;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => findFixtureLeftovers(item, `${path}[${index}]`, hits));
    return hits;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      findFixtureLeftovers(child, `${path}.${key}`, hits);
    }
  }
  return hits;
}

export function assertNoFixtureLeftovers(payload) {
  const hits = findFixtureLeftovers(payload);
  if (hits.length > 0) {
    throw new Error(`输入未完成ID替换，残留 ${FIXTURE_PREFIX}: ${hits.join(', ')}`);
  }
}

// 编号复用检查：artifacts 下已有同名 runPrefix 目录说明该轮已跑过，必须换新编号。
export function findReusedPrefix(prefix, artifactsRoot) {
  assertPrefix(prefix);
  const hits = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === prefix) hits.push(join(dir, entry.name));
      walk(join(dir, entry.name), depth + 1);
    }
  };
  if (existsSync(artifactsRoot)) walk(artifactsRoot, 0);
  return hits;
}

export function assertPrefixUnused(prefix, artifactsRoot) {
  const hits = findReusedPrefix(prefix, artifactsRoot);
  if (hits.length > 0) {
    throw new Error(`runPrefix 已被使用，禁止复用编号续跑: ${hits.join(', ')}`);
  }
}
