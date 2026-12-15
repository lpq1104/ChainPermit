import ledger from "../fixtures/ledger.json" with { type: "json" };
import { AuditError, type AuditPeer } from "./contract.ts";

// 使用与真实查询相同的 B5/B6 返回结构，样例快捷编号仍只供命令行使用。
export function mockPeer(missingApproval = false): AuditPeer {
  const { order, execution, permit, approval, grant, evidence } = ledger;
  const result = queryAudit(order.orderId, missingApproval);
  if (!result.ok) throw new Error("审计样例缺少订单");
  return {
    peerAlias: "mock-orga",
    close() {},
    async evaluate(method, args) {
      switch (method) {
        case "ListRecords": return { items: [order], bookmark: "" };
        case "QueryOrder": if (args.orderId === order.orderId) return order; break;
        case "QueryExecutionById": if (args.executionId === execution.executionId) return { execution, order }; break;
        case "QueryPermit": if (args.permitId === permit.permitId) return permit; break;
        case "QueryApproval": if (!missingApproval && args.approvalId === approval.approvalId) return approval; break;
        case "QueryGrant": if (args.grantId === grant.grantId) return grant; break;
        case "QueryHistory": {
          const group = result.data.history.find(v => v.type === args.type && v.id === args.id);
          if (group) return { items: group.items };
          break;
        }
        case "ListEvidence": return { items: args.orderId === evidence.orderId ? [evidence] : [] };
        case "QueryEvidence": if (args.evidenceId === evidence.evidenceId) return evidence; break;
      }
      throw new AuditError("NOT_FOUND");
    },
  };
}

type Revision = { createTxId: string; lastTxId?: string };

function historyGroup(type: string, id: string, values: Revision[]) {
  return {
    type,
    id,
    items: values.map((value) => ({
      txId: value.lastTxId ?? value.createTxId,
      isDelete: false,
      value,
    })),
  };
}

export function mockSource() {
  return { org: "OrgA", peerAlias: "mock-orga", checkedAt: new Date().toISOString() };
}

// 命令行支持快捷输入。HTTP 路由只接受实际订单号。
export function mockAuditOrder(reference: string, missingApproval = false) {
  const isShortcut = reference === ledger.caseId || reference === ledger.execution.executionId;
  return queryAudit(isShortcut ? ledger.order.orderId : reference, missingApproval);
}

export function queryAudit(orderId: string, missingApproval = false) {
  const { order, execution, permit, approval, grant, previous, meta } = ledger;
  if (orderId !== order.orderId) {
    return {
      ok: false,
      error: { code: "NOT_FOUND", message: "查无对应的模拟采购记录", retryable: false },
      meta,
    } as const;
  }

  const history = [
    historyGroup("Grant", grant.grantId, [previous.grant, grant]),
    historyGroup("Approval", approval.approvalId, [previous.approval, approval]),
    historyGroup("Permit", permit.permitId, [previous.permit, permit]),
    historyGroup("Execution", execution.executionId, [execution]),
    historyGroup("Order", order.orderId, [previous.order, order]),
  ];

  return {
    ok: true,
    data: {
      grant,
      approval: missingApproval ? null : approval,
      permit,
      execution,
      order,
      history: missingApproval ? history.filter((group) => group.type !== "Approval") : history,
      missing: missingApproval ? ["Approval", "history:Approval"] : [],
      source: mockSource(),
    },
    meta,
  } as const;
}
