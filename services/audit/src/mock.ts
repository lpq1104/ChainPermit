import ledger from "../fixtures/ledger.json" with { type: "json" };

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
