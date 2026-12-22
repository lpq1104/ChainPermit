import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  approvalSchema, AuditError, type AuditPeer, digest, evidenceSchema, executionSchema,
  grantSchema, historySchema, id, orderSchema, permitSchema, requireLedger, type Query,
} from "./contract.ts";
import { listEvidence, verifyEvidence } from "./evidence.ts";

const pair = z.object({ execution: executionSchema, order: orderSchema });
const records = z.object({ items: z.array(evidenceSchema) });
const page = z.object({ items: z.array(orderSchema).max(1), bookmark: z.string() });

interface Records {
  order: z.infer<typeof orderSchema>;
  execution: z.infer<typeof executionSchema> | null;
  permit: z.infer<typeof permitSchema> | null;
  grant: z.infer<typeof grantSchema> | null;
  approval: z.infer<typeof approvalSchema> | null;
}

// 在线读取与停服后的离线对照共用关联规则。缺失项由 missing 呈现，矛盾项拒绝通过。
export function linksMatch({ order, execution: ex, permit, grant, approval }: Records) {
  const { orderId, executionId, permitId, planSnapshot, planHash, supplierId, amount } = order;
  const { grantId } = planSnapshot;
  const validExecution = !ex || (ex.executionId === executionId && ex.orderId === orderId
    && ex.permitId === permitId && ex.grantId === grantId && ex.planHash === planHash
    && ex.consumeTxId === order.createTxId && permitId === "p_" + digest(["CP_PERMIT_V1", ex.approvalId])
    && ex.payloadHash === digest(["CP_CONSUME_V1", permitId, planHash, supplierId, amount, "CREATE_ORDER"]));
  const validPermit = !permit || (permit.permitId === permitId && permit.grantId === grantId
    && permit.supplierId === supplierId && permit.amount === amount && permit.planHash === planHash
    && permit.executionId === executionId && permit.status === "Consumed" && permit.lastTxId === order.createTxId
    && (!ex || (permit.approvalId === ex.approvalId && permit.agentIdentity === ex.callerIdentity)));
  // 之后可能有其他消费或撤销。只检查累计占用和授权范围，不要求最后一次写入仍是本单。
  const validGrant = !grant || (grant.grantId === grantId && grant.taskId === planSnapshot.taskId
    && grant.budgetUsed >= amount && grant.allowedSuppliers.includes(supplierId)
    && grant.allowedActions.includes("CREATE_ORDER")
    && (!permit || permit.agentIdentity === grant.agentIdentity)
    && (!ex || ex.callerIdentity === grant.agentIdentity));
  const validApproval = !approval || (approval.approvalId === (ex?.approvalId ?? permit?.approvalId)
    && approval.permitId === permitId && approval.grantId === grantId
    && approval.planHash === planHash && approval.supplierId === supplierId && approval.amount === amount
    && isDeepStrictEqual(approval.planSnapshot, planSnapshot)
    && (!permit || approval.lastTxId === permit.createTxId)
    && (!grant || approval.approverIdentity === grant.principalId));
  return validExecution && validPermit && validGrant && validApproval;
}

async function optional<T>(read: Promise<T>) {
  try {
    return await read;
  } catch (error) {
    if (error instanceof AuditError && error.code === "NOT_FOUND") return null;
    throw error;
  }
}

export class AuditReader {
  constructor(private readonly peer: AuditPeer) {}

  private source() {
    return { org: "OrgA", peerAlias: this.peer.peerAlias, checkedAt: new Date().toISOString() };
  }

  private async read<T>(schema: z.ZodType<T>, method: Query, args: Record<string, string | number>) {
    try {
      const result = schema.safeParse(await this.peer.evaluate(method, args));
      requireLedger(result.success);
      return result.data;
    } catch (error) {
      if (error instanceof AuditError) throw error;
      throw new AuditError("DEPENDENCY_UNAVAILABLE", "QUERY_FAILED");
    }
  }

  async orders() {
    const items = [];
    const seen = new Set<string>();
    let bookmark = "";
    do {
      const result = await this.read(z.object({items:z.array(orderSchema).max(50), bookmark:z.string()}),
        "ListRecords", { type:"Order", limit:50, ...(bookmark && {bookmark}) });
      bookmark = result.bookmark;
      requireLedger(!seen.has(bookmark));
      seen.add(bookmark);
      for (let i=0; i<result.items.length; i+=6) {
        items.push(...await Promise.all(result.items.slice(i,i+6).map(async o => {
          const proof = await this.peer.inspect?.({ txId:o.createTxId, method:"ConsumePermitAndCreateOrder",
            fields:{permitId:o.permitId, planHash:o.planHash, amount:o.amount, supplierId:o.supplierId} }).catch(() => null);
          return { orderId:o.orderId, amount:o.amount, status:o.status, productId:o.planSnapshot.productId,
            quantity:o.planSnapshot.quantity, createdAt:proof?.proposedAt ?? null };
        })));
      }
    } while (bookmark);
    return { items, source:this.source() };
  }

  async inspectOrder(orderId: string) {
    const data = await this.audit(orderId);
    if (!this.peer.inspect) return data;
    const { grant, approval, permit, execution, order } = data;
    const expected: import("./transaction.ts").ExpectedWrite[] = [];
    if (grant) expected.push({txId:grant.createTxId, method:"CreateGrant",
      fields:{grantId:grant.grantId, taskId:grant.taskId, budgetLimit:grant.budgetLimit}});
    if (approval) expected.push({txId:approval.createTxId, method:"ApprovePlan",
      fields:{approvalId:approval.approvalId, grantId:approval.grantId, planHash:approval.planHash}});
    if (permit) expected.push({txId:permit.createTxId, method:"IssuePermit", fields:{approvalId:permit.approvalId}});
    if (execution) expected.push({txId:execution.consumeTxId, method:"ConsumePermitAndCreateOrder",
      fields:{requestId:execution.requestId, permitId:order.permitId, planHash:order.planHash,
        amount:order.amount, supplierId:order.supplierId, action:"CREATE_ORDER"}});
    const confirmation = order.supplierConfirmation;
    if (confirmation) expected.push({txId:confirmation.confirmTxId, method:"ConfirmOrder",
      fields:{orderId, confirmationId:confirmation.confirmationId}});
    const proofs = await Promise.all(expected.map(entry => this.peer.inspect!(entry).catch(() => null)));
    return { ...data, proofs:proofs.filter(result => result !== null), source:this.source() };
  }

  async probe() {
    await this.read(page, "ListRecords", { type: "Order", limit: 1 });
  }

  // 3 号授权侧可先独立核对，不假设 4 号已生成订单。
  async inspectGrant(grantId: string) {
    if (!id.safeParse(grantId).success) throw new AuditError("INVALID_ARGUMENT");
    const grant = await this.read(grantSchema, "QueryGrant", { grantId });
    requireLedger(grant.grantId === grantId);
    const { items } = await this.read(historySchema, "QueryHistory", { type: "Grant", id: grantId });
    requireLedger(items.length > 0 && items.every(v => v.isDelete || v.value.grantId === grantId));
    return { grantId, status: grant.status, historyCount: items.length, source: this.source() };
  }

  close() {
    this.peer.close();
  }

  private async requireOrder(orderId: string) {
    if (!id.safeParse(orderId).success) throw new AuditError("INVALID_ARGUMENT");
    const order = await this.read(orderSchema, "QueryOrder", { orderId });
    requireLedger(order.orderId === orderId);
    return order;
  }

  async audit(orderId: string) {
    const order = await this.requireOrder(orderId);
    const { executionId, permitId, planSnapshot } = order;
    const { grantId } = planSnapshot;
    // 关系断开时尽量使用订单中已知的编号，绝不从其他订单补齐。
    const [record, permit, grant] = await Promise.all([
      optional(this.read(pair, "QueryExecutionById", { executionId })),
      optional(this.read(permitSchema, "QueryPermit", { permitId })),
      optional(this.read(grantSchema, "QueryGrant", { grantId })),
    ]);
    const execution = record?.execution ?? null;
    if (record) requireLedger(isDeepStrictEqual(record.order, order));
    const approvalId = execution?.approvalId ?? permit?.approvalId;
    const approval = approvalId ? await optional(this.read(approvalSchema, "QueryApproval", { approvalId })) : null;
    requireLedger(linksMatch({ grant, approval, permit, execution, order }));

    const objects = [
      ["Grant", grantId, grant, "grantId"], ["Approval", approvalId, approval, "approvalId"],
      ["Permit", permitId, permit, "permitId"], ["Execution", executionId, execution, "executionId"],
      ["Order", orderId, order, "orderId"],
    ] as const;
    const missing: string[] = objects.filter(([, , current]) => !current).map(([type]) => type);
    const groups = await Promise.all(objects.map(async ([type, key, , field]) => {
      if (!key) return null;
      const result = await optional(this.read(historySchema, "QueryHistory", { type, id: key }));
      if (!result?.items.length) return null;
      // 保留 peer 返回的顺序和删除标记，不根据时间重新排序。
      requireLedger(result.items.every(item => item.isDelete || item.value[field] === key));
      return { type, id: key, items: result.items };
    }));
    groups.forEach((group, i) => {
      if (!group) missing.push("history:" + objects[i]![0]);
    });
    return {
      grant, approval, permit, execution, order, history: groups.filter(group => group !== null),
      missing, source: this.source(),
    };
  }

  private async registrations(orderId: string) {
    // 3 号的授权检查还会读取执行、凭证、审批和授权。查询这些关联时也可能抛 NOT_FOUND。
    // 已确认订单存在后，缺少登记只由成功返回的清单判定，不能把关联故障当作缺件。
    const result = await optional(this.read(records, "ListEvidence", { orderId }));
    requireLedger(result);
    const { items } = result;
    requireLedger(items.every(v => v.orderId === orderId)
      && new Set(items.map(v => v.evidenceId)).size === items.length);
    return items;
  }

  async list(orderId: string) {
    await this.requireOrder(orderId);
    const items = await this.registrations(orderId);
    return { orderId, items: listEvidence(items), source: this.source() };
  }

  async verify(orderId: string, evidenceId: string, content?: Uint8Array) {
    if (!id.safeParse(evidenceId).success) throw new AuditError("INVALID_ARGUMENT");
    if (content && content.byteLength > 5 * 1024 * 1024) throw new AuditError("PAYLOAD_TOO_LARGE");
    await this.requireOrder(orderId);
    const record = await optional(this.read(evidenceSchema, "QueryEvidence", { evidenceId }));
    if (record && record.orderId !== orderId) throw new AuditError("NOT_FOUND");
    if (record) requireLedger(record.evidenceId === evidenceId);
    else requireLedger(!(await this.registrations(orderId)).some(v => v.evidenceId === evidenceId));
    return verifyEvidence(evidenceId, record, content);
  }
}
