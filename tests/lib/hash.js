// 契约 A/B 节的确定性摘要与确定性ID算法。
// 本文件是9号的独立实现，用于与3/4号链码实现交叉校验；不得作为链码代码复用后声称已验证。
import { createHash } from 'node:crypto';

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// 契约 B2.4/B5.1 要求对“无空白、无换行”的有序数组JSON求摘要；JSON.stringify 对数组不插入空白。
// 数字必须是安全整数，这里显式拒绝非整数与超范围值，避免与链码的重算结果静默不一致。
export function digestOfArray(values) {
  for (const value of values) {
    if (typeof value === 'number' && (!Number.isSafeInteger(value))) {
      throw new Error(`摘要数组包含非安全整数: ${value}`);
    }
    if (value === null || value === undefined) {
      throw new Error('摘要数组不允许 null/undefined');
    }
  }
  return sha256Hex(JSON.stringify(values));
}

// B2.4：planHash 对 PlanSnapshot 的固定字段顺序求摘要，键名顺序不参与。
// 契约 B2.3 规定快照“必填且仅允许以下字段”，多余字段直接报错，避免夹带字段绕过绑定。
export function planHash(snapshot) {
  const fields = [
    'schemaVersion', 'taskId', 'grantId', 'quoteId', 'quoteVersion', 'supplierId',
    'productId', 'quantity', 'unitPrice', 'amount', 'deliveryDays', 'warrantyMonths',
  ];
  const missing = fields.filter((name) => snapshot?.[name] === undefined);
  if (missing.length > 0) {
    throw new Error(`PlanSnapshot 缺字段: ${missing.join(',')}`);
  }
  const extra = Object.keys(snapshot).filter((name) => !fields.includes(name));
  if (extra.length > 0) {
    throw new Error(`PlanSnapshot 含未定义字段: ${extra.join(',')}`);
  }
  return digestOfArray(['CP_PLAN_V1', ...fields.map((name) => snapshot[name])]);
}

// B5.1 确定性ID：全部由摘要派生，调用方不得自选。
export function permitId(approvalId) {
  return `p_${digestOfArray(['CP_PERMIT_V1', approvalId])}`;
}

export function executionId(canonicalIdentity, requestId) {
  return `e_${digestOfArray(['CP_EXEC_V1', canonicalIdentity, requestId])}`;
}

export function orderId(executionIdValue) {
  return `o_${digestOfArray(['CP_ORDER_V1', executionIdValue])}`;
}

// B2.4 消费摘要：requestId 不参与，而作为独立唯一键。
export function payloadHash({ permitId: permit, planHash: hash, supplierId, amount, action }) {
  return digestOfArray(['CP_CONSUME_V1', permit, hash, supplierId, amount, action]);
}

// A5/B5.1：confirmationId 对 orderId 原文 UTF-8 求摘要，不套 JSON 数组（已用契约 C10 样例校验）。
export function confirmationId(orderIdValue) {
  return `c_${sha256Hex(orderIdValue)}`;
}

// A8：证据摘要按文件原始字节计算，不接受调用方自报值。
export function sha256Bytes(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
