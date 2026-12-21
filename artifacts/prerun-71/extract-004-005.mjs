// 汇总 prerun-71 中 CP-API-004/005 每轮的关键行为，供报告使用。
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = 'd:\\区块链\\artifacts\\prerun-71';
const pick = (checks, pattern) => checks.filter((item) => pattern.test(item.name)).map((item) => `${item.ok ? 'OK' : 'NG'} ${item.name} :: ${item.detail}`);
const short = (tx) => (typeof tx === 'string' ? tx.slice(0, 8) : tx);

for (const caseId of ['CP-API-004', 'CP-API-005']) {
  const dir = join(ROOT, caseId);
  for (const run of readdirSync(dir).sort()) {
    const base = join(dir, run);
    const checks = JSON.parse(readFileSync(join(base, 'checks.json'), 'utf8'));
    const result = existsSync(join(base, 'result.json')) ? JSON.parse(readFileSync(join(base, 'result.json'), 'utf8')) : null;
    const response = JSON.parse(readFileSync(join(base, 'response.json'), 'utf8'));
    const env = JSON.parse(readFileSync(join(base, 'env.json'), 'utf8'));
    const down = (env.operations ?? []).find((item) => item.action === 'orderer-down-window');
    console.log(`\n### ${caseId} ${run}  passed=${result?.passed} downMs=${down?.downMs} commit=${result?.commit?.status} tx=${short(result?.commit?.txId)}`);
    console.log(`reason: ${result?.reason}`);
    for (const line of pick(checks, /停机期间|202|operationId|Operation|重试|预算|订单|凭证|plan/i)) console.log(`  - ${line}`);
    const keys = Object.keys(response).filter((key) => /approve|consume|operation|plan|byRequest|grantAfter|permitAfter|retry/i.test(key));
    console.log(`  http: ${keys.map((key) => `${key}=${response[key]?.status}${response[key]?.json?.error?.code ? '/' + response[key].json.error.code : ''}${response[key]?.json?.replayed ? '/replayed' : ''}${response[key]?.json?.transaction?.status ? '/tx:' + response[key].json.transaction.status : ''}`).join(' | ')}`);
  }
}
