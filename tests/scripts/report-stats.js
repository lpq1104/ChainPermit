#!/usr/bin/env node
// 正式实验统计入口：从 artifacts 原始记录复算分母、通过率与延迟，不读取任何汇总缓存。
// 用法：
//   node scripts/report-stats.js                # 打印预跑与正式两段
//   node scripts/report-stats.js --formal-only  # 只看正式样本
//   node scripts/report-stats.js --json         # 输出机器可读 JSON
//   node scripts/report-stats.js --out artifacts/stats/20261221.json
// 规则：只有 result.json 里 formal=true 的轮次计入正式分母；UNKNOWN（undetermined）单独计数，不算通过。
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TESTS_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(TESTS_ROOT, '..');
const ARTIFACTS = join(REPO_ROOT, 'artifacts');

function parseArgs(argv) {
  const args = { formalOnly: false, json: false, out: null };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--formal-only') args.formalOnly = true;
    else if (key === '--json') args.json = true;
    else if (key === '--out') args.out = argv[++index];
    else if (key === '--help') {
      console.log('用法: node scripts/report-stats.js [--formal-only] [--json] [--out <文件>]');
      process.exit(0);
    } else throw new Error(`未知参数: ${key}`);
  }
  return args;
}

// 逐条读取 artifacts/<batch>/<caseId>/<prefix>/result.json，按轮次而不是按目录名判断。
function collect() {
  const rounds = [];
  for (const batch of readdirSync(ARTIFACTS)) {
    const batchDir = join(ARTIFACTS, batch);
    if (!/^(prerun|formal)-\d{2}$/.test(batch)) continue;
    let cases;
    try { cases = readdirSync(batchDir); } catch { continue; }
    for (const caseId of cases) {
      if (!caseId.startsWith('CP-')) continue;
      const caseDir = join(batchDir, caseId);
      let runs;
      try { runs = readdirSync(caseDir); } catch { continue; }
      for (const prefix of runs) {
        const file = join(caseDir, prefix, 'result.json');
        if (!existsSync(file)) continue;
        let record;
        try { record = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
        rounds.push({
          batch,
          caseId,
          prefix,
          formal: record.formal === true,
          passed: record.passed === true,
          undetermined: record.undetermined === true,
          commitStatus: record.commit?.status ?? null,
          e2eMs: record.timing?.e2eMs ?? null,
          commitMs: record.timing?.commitMs ?? null,
          freeze: record.environment?.freeze?.release ?? null,
        });
      }
    }
  }
  return rounds;
}

// 延迟统计：均值、中位数（偶数取中间两数平均）、P95（nearest-rank，向上取整）。
function latency(values) {
  const list = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);
  if (list.length === 0) return { n: 0, mean: null, median: null, p95: null };
  const mean = list.reduce((sum, value) => sum + value, 0) / list.length;
  const mid = Math.floor(list.length / 2);
  const median = list.length % 2 === 0 ? (list[mid - 1] + list[mid]) / 2 : list[mid];
  const p95 = list[Math.max(0, Math.ceil(0.95 * list.length) - 1)];
  return {
    n: list.length,
    mean: Number(mean.toFixed(1)),
    median: Number(median.toFixed(1)),
    p95: Number(p95.toFixed(1)),
  };
}

function summarize(rounds) {
  const byCase = new Map();
  for (const round of rounds) {
    const key = `${round.caseId}`;
    const entry = byCase.get(key) ?? { caseId: round.caseId, batches: new Set(), rounds: 0, passed: 0, failed: 0, undetermined: 0, e2e: [], commit: [] };
    entry.batches.add(round.batch);
    entry.rounds += 1;
    if (round.passed) entry.passed += 1; else entry.failed += 1;
    if (round.undetermined) entry.undetermined += 1;
    if (round.e2eMs !== null) entry.e2e.push(round.e2eMs);
    if (round.commitMs !== null) entry.commit.push(round.commitMs);
    byCase.set(key, entry);
  }
  return [...byCase.values()]
    .sort((a, b) => a.caseId.localeCompare(b.caseId))
    .map((entry) => ({
      caseId: entry.caseId,
      batches: [...entry.batches].sort(),
      rounds: entry.rounds,
      passed: entry.passed,
      failed: entry.failed,
      undetermined: entry.undetermined,
      passRate: entry.rounds === 0 ? null : Number((entry.passed / entry.rounds * 100).toFixed(1)),
      e2eMs: latency(entry.e2e),
      commitMs: latency(entry.commit),
    }));
}

function table(title, summary, total) {
  const lines = [`### ${title}`, '', '| 用例 | 轮次 | 通过 | 失败 | UNKNOWN | 通过率% | e2e n/均值/中位/P95 (ms) | commit 均值/P95 (ms) | 批次 |', '|---|---|---|---|---|---|---|---|---|'];
  for (const row of summary) {
    lines.push(`| ${row.caseId} | ${row.rounds} | ${row.passed} | ${row.failed} | ${row.undetermined} | ${row.passRate ?? '-'} | ${row.e2eMs.n}/${row.e2eMs.mean ?? '-'}/${row.e2eMs.median ?? '-'}/${row.e2eMs.p95 ?? '-'} | ${row.commitMs.mean ?? '-'}/${row.commitMs.p95 ?? '-'} | ${row.batches.join(' ')} |`);
  }
  lines.push('');
  lines.push(`合计：${total.rounds} 轮，通过 ${total.passed}，失败 ${total.failed}，UNKNOWN ${total.undetermined}。`);
  return lines.join('\n');
}

function totals(summary) {
  return summary.reduce((acc, row) => ({
    rounds: acc.rounds + row.rounds,
    passed: acc.passed + row.passed,
    failed: acc.failed + row.failed,
    undetermined: acc.undetermined + row.undetermined,
  }), { rounds: 0, passed: 0, failed: 0, undetermined: 0 });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const all = collect();
  const formal = all.filter((round) => round.formal);
  const prerun = all.filter((round) => !round.formal);
  const report = {
    generatedAt: new Date().toISOString(),
    formalRounds: formal.length,
    prerunRounds: prerun.length,
    formal: summarize(formal),
    prerun: summarize(prerun),
    note: '只有 formal=true 的轮次计入正式分母；UNKNOWN 单独计数、不算通过；延迟按 result.json 的 timing 复算，P95 采用 nearest-rank。',
  };
  if (args.out) {
    const target = resolve(REPO_ROOT, args.out);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(report, null, 2));
    console.log(`已写入 ${target}`);
  }
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const formalSummary = summarize(formal);
  const prerunSummary = summarize(prerun);
  console.log(table(`正式样本（formal=true）：${formal.length} 轮`, formalSummary, totals(formalSummary)));
  if (!args.formalOnly) {
    console.log('');
    console.log(table(`预跑样本（formal=false，不计正式分母）：${prerun.length} 轮`, prerunSummary, totals(prerunSummary)));
  }
  if (formal.length === 0) console.log('\n正式样本为 0：D10 尚未开始，任何预跑都不得写入正式结论。');
}

main();
