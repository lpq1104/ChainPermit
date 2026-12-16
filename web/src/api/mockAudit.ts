// 审计服务（7号）mock 适配器：覆盖关联查询、证据清单与文件核验（契约 A6）。
// 关联对象缺失时返回 null 并写入 missing；证据只证明登记摘要，不代表文件已比较。
// 快捷编号 demo01_order 只在 mock 可用；真实服务只接受实际订单号。

import { ApiError, type ApiSuccess, type AuditEvidenceList, type AuditOrder, type EvidenceCheck, type EvidenceVerifyResult } from './types'

const SHORTCUT_ORDER_ID = 'demo01_order'
const ORDER_ID = 'o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4'
const EVIDENCE_ID = 'demo01_evidence'
const REGISTERED_CONTENT = 'chainpermit evidence demo'
const MISSING_SUFFIX = '_missing'

const ORDER_REF = {
  schemaVersion: 1,
  orderId: ORDER_ID,
  executionId: 'e_785863373cab6eedf90f6ad1a0bd3d9e9b89870c92ae757709280f939d688077',
  permitId: 'p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6',
  supplierId: 'supplier_01',
  amount: 190000,
  status: 'Confirmed',
}

function source() {
  return { org: 'OrgA' as const, peerAlias: 'mock-orga', checkedAt: new Date().toISOString() }
}

function notFound(): never {
  throw new ApiError({ code: 'NOT_FOUND', message: '查无该订单（mock 仅含样例订单）', httpStatus: 404 })
}

function resolveOrderId(input: string): { orderId: string; missingApproval: boolean } {
  if (input === SHORTCUT_ORDER_ID) return { orderId: ORDER_ID, missingApproval: false }
  if (input === `${SHORTCUT_ORDER_ID}${MISSING_SUFFIX}`) return { orderId: ORDER_ID, missingApproval: true }
  return { orderId: input, missingApproval: false }
}

function buildAuditOrder(missingApproval: boolean): AuditOrder {
  const history = [
    { type: 'Grant', id: 'demo01_grant', items: [{ txId: 'mock_grant_tx', isDelete: false, value: { grantId: 'demo01_grant' } }] },
    { type: 'Approval', id: 'demo01_approval', items: [{ txId: 'mock_approval_tx', isDelete: false, value: { approvalId: 'demo01_approval' } }] },
    { type: 'Permit', id: ORDER_REF.permitId, items: [{ txId: 'mock_permit_tx', isDelete: false, value: { permitId: ORDER_REF.permitId } }] },
    { type: 'Execution', id: ORDER_REF.executionId, items: [{ txId: 'mock_consume_tx', isDelete: false, value: { executionId: ORDER_REF.executionId } }] },
    { type: 'Order', id: ORDER_ID, items: [{ txId: 'mock_consume_tx', isDelete: false, value: { orderId: ORDER_ID } }] },
  ]
  return {
    grant: {
      schemaVersion: 1,
      grantId: 'demo01_grant',
      taskId: 'demo01_task',
      budgetLimit: 200000,
      allowedActions: ['CREATE_ORDER'],
      status: 'Active',
    },
    approval: missingApproval
      ? null
      : { schemaVersion: 1, approvalId: 'demo01_approval', grantId: 'demo01_grant', amount: 190000, status: 'Approved' },
    permit: { schemaVersion: 1, permitId: ORDER_REF.permitId, approvalId: 'demo01_approval', status: 'Active' },
    execution: {
      schemaVersion: 1,
      executionId: ORDER_REF.executionId,
      orderId: ORDER_ID,
      requestId: 'req_demo01',
      status: 'Committed',
    },
    order: ORDER_REF,
    history: missingApproval ? history.filter((group) => group.type !== 'Approval') : history,
    missing: missingApproval ? ['Approval', 'history:Approval'] : [],
    source: source(),
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function decodeBase64(input: string): Uint8Array {
  try {
    const binary = atob(input)
    return Uint8Array.from(binary, (char) => char.charCodeAt(0))
  } catch {
    throw new ApiError({ code: 'INVALID_ARGUMENT', message: 'contentBase64 不是严格标准 base64', httpStatus: 400 })
  }
}

export const mockAuditApi = {
  async getOrder(orderId: string): Promise<ApiSuccess<AuditOrder>> {
    const { orderId: resolved, missingApproval } = resolveOrderId(orderId)
    if (resolved !== ORDER_ID) notFound()
    return { ok: true, data: buildAuditOrder(missingApproval), meta: { mode: 'mock' } }
  },

  async getEvidence(orderId: string): Promise<ApiSuccess<AuditEvidenceList>> {
    const { orderId: resolved } = resolveOrderId(orderId)
    if (resolved !== ORDER_ID) notFound()
    const expectedHash = await sha256Hex(new TextEncoder().encode(REGISTERED_CONTENT))
    const items: EvidenceCheck[] = [
      { kind: 'QUOTE_SNAPSHOT', result: 'MISSING', reason: 'EVIDENCE_NOT_REGISTERED' },
      { kind: 'AGENT_TRACE', result: 'MISSING', reason: 'EVIDENCE_NOT_REGISTERED' },
      {
        kind: 'EXECUTION_LOG',
        evidenceId: EVIDENCE_ID,
        expectedHash,
        registrantIdentity: 'x509::CN=orgp-supervisor',
        createTxId: 'mock_register_tx',
        result: 'REGISTERED',
      },
    ]
    return { ok: true, data: { orderId: resolved, items, source: source() }, meta: { mode: 'mock' } }
  },

  async verifyEvidence(orderId: string, evidenceId: string, contentBase64?: string): Promise<ApiSuccess<EvidenceVerifyResult>> {
    const { orderId: resolved } = resolveOrderId(orderId)
    if (resolved !== ORDER_ID) notFound()
    const expectedHash = await sha256Hex(new TextEncoder().encode(REGISTERED_CONTENT))
    if (evidenceId !== EVIDENCE_ID) {
      return {
        ok: true,
        data: { evidenceId, result: 'MISSING', reason: 'EVIDENCE_NOT_REGISTERED' },
        meta: { mode: 'mock' },
      }
    }
    if (contentBase64 === undefined) {
      return {
        ok: true,
        data: { evidenceId, expectedHash, result: 'MISSING', reason: 'CONTENT_NOT_PROVIDED' },
        meta: { mode: 'mock' },
      }
    }
    const actualHash = await sha256Hex(decodeBase64(contentBase64))
    return {
      ok: true,
      data: { evidenceId, expectedHash, actualHash, result: actualHash === expectedHash ? 'MATCH' : 'MISMATCH' },
      meta: { mode: 'mock' },
    }
  },
}