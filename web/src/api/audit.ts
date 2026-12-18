// 审计服务（7号）客户端（契约 A6）：关联查询、证据清单与文件核验。
// 只读查询 OrgA；核验只上传本地文件字节，由服务端比较登记摘要。

import { BASE_URLS, USE_MOCK } from './config'
import { auditorHeaders, requestJson } from './http'
import { mockAuditApi } from './mockAudit'
import type { ApiSuccess, AuditEvidenceList, AuditOrder, EvidenceVerifyResult } from './types'

export interface AuditApi {
  getOrder(orderId: string): Promise<ApiSuccess<AuditOrder>>
  getEvidence(orderId: string): Promise<ApiSuccess<AuditEvidenceList>>
  verifyEvidence(orderId: string, evidenceId: string, contentBase64?: string): Promise<ApiSuccess<EvidenceVerifyResult>>
}

const realAuditApi: AuditApi = {
  async getOrder(orderId) {
    return requestJson<AuditOrder>(
      BASE_URLS.audit,
      `/api/v1/audit/orders/${encodeURIComponent(orderId)}`,
      { method: 'GET', headers: auditorHeaders() },
      '审计服务',
    )
  },
  async getEvidence(orderId) {
    return requestJson<AuditEvidenceList>(
      BASE_URLS.audit,
      `/api/v1/audit/orders/${encodeURIComponent(orderId)}/evidence`,
      { method: 'GET', headers: auditorHeaders() },
      '审计服务',
    )
  },
  async verifyEvidence(orderId, evidenceId, contentBase64) {
    return requestJson<EvidenceVerifyResult>(
      BASE_URLS.audit,
      '/api/v1/audit/verify-evidence',
      {
        method: 'POST',
        headers: auditorHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(contentBase64 === undefined ? { orderId, evidenceId } : { orderId, evidenceId, contentBase64 }),
      },
      '审计服务',
    )
  },
}

export const auditApi: AuditApi = USE_MOCK ? mockAuditApi : realAuditApi