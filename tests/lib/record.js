// 每轮结果记录的唯一结构定义。字段来源：docs/development-handoff.md §8 测试记录 + §12 结果目录。
// 校验规则用于阻止三类常见造假：mock 结果计入正式样本、UNKNOWN 未追查计入成功、令牌密钥进仓库。
import { join } from 'node:path';

export const MODES = ['real', 'mock', 'db-baseline'];
// 单个HTTP服务的运行模式只有两种；'db-baseline' 不是服务模式。
export const SERVICE_MODES = ['real', 'mock'];
export const COMMIT_STATUSES = ['VALID', 'INVALID', 'UNKNOWN', 'NOT_SUBMITTED'];
export const BUSINESS_ID_KEYS = [
  'taskId', 'grantId', 'planId', 'approvalId', 'requestId', 'permitId',
  'executionId', 'orderId', 'evidenceId', 'operationId', 'confirmationId',
];

const CASE_ID_RE = /^CP-[A-Z]+-\d{3}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,96}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const SECRET_KEY_RE = /token|secret|passw|privatekey|api[_-]?key|credentials/i;
const SECRET_VALUE_RE = /Bearer\s+[A-Za-z0-9._~+/=-]{16,}|-----BEGIN [A-Z ]+-----/;

const REQUIRED_KEYS = [
  'caseId', 'runId', 'batchId', 'mode', 'formal', 'environment', 'identities',
  'inputDigest', 'businessIds', 'commit', 'orderCount', 'supplierBusinessCount',
  'timing', 'startedAt', 'finishedAt', 'passed', 'reason',
];

// 可选字段；未列出的顶层字段一律报错，避免拼错字段名时规则静默失效（如把 budgetUsed 写成 budgetUesd）。
const OPTIONAL_KEYS = [
  'proposalError', 'peers', 'budgetUsed', 'txIds', 'undetermined', 'notApplicable', 'notes', 'evidenceDir',
];

export function resultRelPath(batchId, caseId, runId) {
  return join('artifacts', batchId, caseId, runId, 'result.json');
}

// 未跑过的轮次用空模板起步，不填任何推测值；无法取得的值一律 'NOT_CONFIGURED'。
export function emptyResult({ caseId, runId, batchId, mode }) {
  return {
    caseId,
    runId,
    batchId,
    mode,
    formal: false,
    environment: {
      fabricVersion: 'NOT_CONFIGURED',
      chaincodeVersion: 'NOT_CONFIGURED',
      nodeVersion: process.version,
      services: {},
    },
    identities: {
      supervisor: 'NOT_CONFIGURED',
      agent: 'NOT_CONFIGURED',
      supplier: 'NOT_CONFIGURED',
      auditor: 'NOT_CONFIGURED',
    },
    inputDigest: '',
    businessIds: {},
    txIds: {},
    commit: { status: 'NOT_SUBMITTED' },
    orderCount: 0,
    supplierBusinessCount: 0,
    timing: {},
    startedAt: '',
    finishedAt: '',
    passed: false,
    reason: '待执行',
    notApplicable: [],
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeNonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function validateResult(record) {
  const errors = [];
  const push = (message) => errors.push(message);
  if (!isPlainObject(record)) return ['结果记录必须是对象'];

  for (const key of REQUIRED_KEYS) {
    if (record[key] === undefined || record[key] === null) push(`缺必填字段 ${key}`);
  }
  const allowedKeys = new Set([...REQUIRED_KEYS, ...OPTIONAL_KEYS]);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) push(`未知字段 ${key}；字段名拼错会让对应规则静默失效`);
  }

  if (typeof record.caseId === 'string' && !CASE_ID_RE.test(record.caseId)) {
    push(`caseId 不符合 CP-<场景>-<三位序号>: ${record.caseId}`);
  }
  if (typeof record.runId !== 'string' || !ID_RE.test(record.runId)) {
    push('runId 必须是业务ID格式');
  }
  if (typeof record.batchId !== 'string' || record.batchId.length === 0) {
    push('batchId 必须非空');
  }
  if (!MODES.includes(record.mode)) push(`mode 必须是 ${MODES.join('/')}`);
  if (typeof record.formal !== 'boolean') push('formal 必须是布尔值');

  // mock 只能用于并行开发：不得进入正式样本，也不得伪造 VALID。
  if (record.formal === true && record.mode === 'mock') {
    push('mock 结果不得计入正式样本（formal 必须为 false）');
  }
  if (record.mode === 'mock' && record.commit?.status === 'VALID') {
    push('mock 结果不得伪造 VALID');
  }
  // 数据库A组提交只发生在本地 SQLite，必须与真实链上 VALID 可区分。
  if (record.mode === 'db-baseline') {
    if (record.commit?.status === 'UNKNOWN') push('db-baseline 本地事务不产生 UNKNOWN，应区分事务失败原因');
    if (record.commit?.local !== true) push('db-baseline 的 commit.local 必须为 true');
    for (const [name, txId] of Object.entries(record.txIds ?? {})) {
      if (typeof txId !== 'string' || !txId.startsWith('local-')) {
        push(`db-baseline 的 txIds.${name} 必须以 local- 开头，避免与链上交易混淆`);
      }
    }
    if (record.commit?.txId !== undefined
      && (typeof record.commit.txId !== 'string' || !record.commit.txId.startsWith('local-'))) {
      push('db-baseline 的 commit.txId 必须以 local- 开头');
    }
  }
  if (record.mode === 'real' && record.commit?.local === true) {
    push('real 模式的提交不得标记为本地事务');
  }

  const status = record.commit?.status;
  if (!COMMIT_STATUSES.includes(status)) {
    push(`commit.status 必须是 ${COMMIT_STATUSES.join('/')}`);
  }
  if (status === 'INVALID' && !record.commit?.validationCode) {
    push('INVALID 必须带原验证码 validationCode');
  }
  if (status === 'VALID' && !record.commit?.txId && record.mode === 'real') {
    push('real 模式 VALID 必须提供 txId');
  }
  if (status === 'UNKNOWN' && record.undetermined !== true) {
    push('UNKNOWN 必须显式标 undetermined=true 并附追查记录；未追查的未知结果不计成功率');
  }
  if (record.undetermined === true && record.passed === true) {
    push('undetermined 的轮次不能判定为通过');
  }

  if (!isPlainObject(record.environment)) {
    push('environment 必须是对象');
  } else {
    for (const key of ['fabricVersion', 'chaincodeVersion', 'nodeVersion']) {
      if (typeof record.environment[key] !== 'string' || record.environment[key].length === 0) {
        push(`environment.${key} 必须为非空字符串（未取得写 NOT_CONFIGURED）`);
      }
    }
    if (!isPlainObject(record.environment.services)) {
      push('environment.services 必须是对象（没有HTTP依赖时可为空对象）');
    } else if (Object.keys(record.environment.services).length === 0) {
      // A组不调用任何HTTP服务；real/mock 轮次必须写明实际调用的服务及模式。
      if (record.mode !== 'db-baseline') {
        push('real/mock 轮次必须记录本次实际调用的服务及其模式');
      }
    } else {
      for (const [name, service] of Object.entries(record.environment.services)) {
        if (!isPlainObject(service) || typeof service.baseUrl !== 'string') {
          push(`environment.services.${name}.baseUrl 必须为字符串`);
          continue;
        }
        if (!SERVICE_MODES.includes(service.mode)) {
          push(`environment.services.${name}.mode 非法: ${service.mode}（只能是 real/mock）`);
        }
      }
    }
    if (record.environment.modelId !== undefined && typeof record.environment.modelId !== 'string') {
      push('environment.modelId 必须是字符串（固定模型后填写）');
    }
  }

  if (!isPlainObject(record.identities)) {
    push('identities 必须是对象');
  } else {
    for (const role of ['supervisor', 'agent', 'supplier', 'auditor']) {
      if (typeof record.identities[role] !== 'string' || record.identities[role].length === 0) {
        push(`identities.${role} 必须记录本次调用身份别名（未取得写 NOT_CONFIGURED）`);
      }
    }
  }

  if (typeof record.inputDigest !== 'string' || !HASH_RE.test(record.inputDigest)) {
    push('inputDigest 必须是64位小写十六进制摘要');
  }

  if (!isPlainObject(record.businessIds)) {
    push('businessIds 必须是对象');
  } else {
    for (const [key, value] of Object.entries(record.businessIds)) {
      if (!BUSINESS_ID_KEYS.includes(key)) push(`businessIds.${key} 不是约定的ID键`);
      if (typeof value !== 'string' || !ID_RE.test(value)) push(`businessIds.${key} 不符合业务ID格式`);
    }
    // 健康检查、依赖故障等轮次可以没有业务对象；但一旦有提交，必须能定位到具体业务ID。
    const committed = status === 'VALID' || status === 'INVALID';
    if (committed && Object.keys(record.businessIds).length === 0) {
      push('有 VALID/INVALID 提交时必须记录至少一个业务ID');
    }
  }

  if (record.txIds !== undefined) {
    if (!isPlainObject(record.txIds)) {
      push('txIds 必须是对象');
    } else {
      for (const [key, value] of Object.entries(record.txIds)) {
        if (typeof value !== 'string' || value.length === 0) push(`txIds.${key} 必须为非空字符串`);
      }
    }
  }

  if (!isSafeNonNegativeInt(record.orderCount)) push('orderCount 必须是非负安全整数');
  if (!isSafeNonNegativeInt(record.supplierBusinessCount)) push('supplierBusinessCount 必须是非负安全整数');
  if (record.budgetUsed !== undefined && !isSafeNonNegativeInt(record.budgetUsed)) {
    push('budgetUsed 必须是非负安全整数');
  }

  if (!isPlainObject(record.timing)) {
    push('timing 必须是对象');
  } else {
    const allowed = ['modelMs', 'commitMs', 'e2eMs', 'totalMs'];
    for (const [key, value] of Object.entries(record.timing)) {
      if (!allowed.includes(key)) push(`timing.${key} 不是约定的耗时键`);
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        push(`timing.${key} 必须为非负数值（毫秒）`);
      }
    }
  }

  for (const key of ['startedAt', 'finishedAt']) {
    if (typeof record[key] !== 'string' || !ISO_UTC_RE.test(record[key])) {
      push(`${key} 必须是 UTC ISO 8601 时间`);
    }
  }
  if (ISO_UTC_RE.test(record.startedAt ?? '') && ISO_UTC_RE.test(record.finishedAt ?? '')) {
    if (Date.parse(record.finishedAt) < Date.parse(record.startedAt)) {
      push('finishedAt 不能早于 startedAt');
    }
  }

  if (typeof record.passed !== 'boolean') push('passed 必须是布尔值');
  if (typeof record.reason !== 'string' || record.reason.trim().length === 0) {
    push('reason 必须写明判定原因（通过也要写）');
  }
  if (record.notApplicable !== undefined) {
    if (!Array.isArray(record.notApplicable) || record.notApplicable.some((item) => typeof item !== 'string')) {
      push('notApplicable 必须是字符串数组');
    }
  }
  if (record.proposalError !== undefined) {
    if (!isPlainObject(record.proposalError) || typeof record.proposalError.code !== 'string') {
      push('proposalError 必须含字符串 code');
    }
  }
  if (record.peers !== undefined) {
    if (!isPlainObject(record.peers)) {
      push('peers 必须是对象');
    } else {
      for (const name of Object.keys(record.peers)) {
        if (!['orgP', 'orgS', 'orgA'].includes(name)) push(`peers.${name} 不是约定组织（orgP/orgS/orgA）`);
      }
    }
  }

  // 脱敏：禁止把令牌、私钥、模型密钥写进结果文件。
  const scan = (value, path) => {
    if (typeof value === 'string') {
      if (SECRET_VALUE_RE.test(value)) push(`${path} 疑似包含凭据，必须脱敏`);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => scan(item, `${path}[${index}]`));
      return;
    }
    if (isPlainObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (SECRET_KEY_RE.test(key) && child !== undefined && child !== '' && child !== 'NOT_CONFIGURED') {
          push(`${path}.${key} 是凭据类字段，结果文件不得保存`);
        }
        scan(child, `${path}.${key}`);
      }
    }
  };
  scan(record, '$');

  return errors;
}

export function buildResult(recordFields) {
  const record = { ...recordFields };
  if (record.notApplicable === undefined) record.notApplicable = [];
  const errors = validateResult(record);
  if (errors.length > 0) {
    throw new Error(`结果记录不合规:\n- ${errors.join('\n- ')}`);
  }
  return record;
}
