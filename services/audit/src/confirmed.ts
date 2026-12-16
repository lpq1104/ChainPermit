import { isDeepStrictEqual } from "node:util";
import { type AuditReader, linksMatch } from "./reader.ts";

type Audit = Awaited<ReturnType<AuditReader["audit"]>>;

// 停服复查只选已确认且历史齐备的订单。普通 A6 查询仍保留缺项、待确认状态与 peer 原顺序。
export function confirmedTrace(data: Audit) {
  const { grant, approval, permit, execution, order, history } = data;
  if (!grant || !approval || !permit || !execution || data.missing.length || history.length !== 5
    || order.status !== "Confirmed" || !order.supplierConfirmation) return false;

  const consume = order.createTxId;
  if (!linksMatch(data)) return false;

  const groups = [
    ["Grant", "grantId", grant.grantId, grant, consume],
    ["Approval", "approvalId", approval.approvalId, approval, permit.createTxId],
    ["Permit", "permitId", permit.permitId, permit, consume],
    ["Execution", "executionId", execution.executionId, execution, consume],
    ["Order", "orderId", order.orderId, order, order.supplierConfirmation.confirmTxId],
  ] as const;
  return groups.every(([type, field, id, current, transition]) => {
    const items = history.find(g => g.type === type && g.id === id)?.items;
    if (!items || new Set(items.map(i => i.txId)).size !== items.length) return false;
    if (items.some(i => !i.isDelete && (i.value[field] !== id || i.value.createTxId !== current.createTxId
      || (i.value.lastTxId ?? i.value.createTxId) !== i.txId))) return false;
    // 同一 Grant 后续可能有其他订单或撤销，消费记录和当前记录不一定是同一笔交易。
    return items.some(i => !i.isDelete && i.txId === current.createTxId)
      && items.some(i => !i.isDelete && i.txId === transition)
      && items.some(i => i.txId === (current.lastTxId ?? current.createTxId) && isDeepStrictEqual(i.value, current));
  });
}
