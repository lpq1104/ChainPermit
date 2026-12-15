// AI 服务（6号）真实 HTTP 客户端（契约 A7）。浏览器使用主管会话令牌；
// 模型 / agent 凭据只留在后端。202 / COMMIT_TIMEOUT 映射为 pending，不得显示成功。

import { BASE_URLS, SESSION_TOKENS, USE_MOCK } from './config'
import { mockAgentApi } from './mockAgent'
import { ApiError, type ApiFailure, type ApiSuccess, type Run, type RunTracePage } from './types'

function supervisorHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...extra,
    ...(SESSION_TOKENS.supervisor ? { Authorization: `Bearer ${SESSION_TOKENS.supervisor}` } : {}),
  }
}

async function parseEnvelope<T>(res: Response): Promise<ApiSuccess<T>> {
  const body = (await res.json().catch(() => null)) as ApiSuccess<T> | ApiFailure | null
  if (res.ok && body && body.ok === true) {
    return body
  }
  const failure = body && body.ok === false ? body : null
  const pending = res.status === 202 || failure?.error.code === 'COMMIT_TIMEOUT'
  throw new ApiError({
    code: failure?.error.code ?? 'INTERNAL_ERROR',
    message: failure?.error.message ?? `AI 服务返回 HTTP ${res.status}`,
    httpStatus: res.status,
    retryable: failure?.error.retryable ?? false,
    pending,
    operationId: failure?.operationId ?? failure?.recovery?.operationId,
    transaction: failure?.transaction,
    recovery: failure?.recovery,
  })
}

async function requestJson<T>(path: string, init: RequestInit): Promise<ApiSuccess<T>> {
  let res: Response
  try {
    res = await fetch(`${BASE_URLS.agent}${path}`, init)
  } catch {
    throw new ApiError({
      code: 'NETWORK_ERROR',
      message: '无法连接 AI 服务，请检查 BASE_URL 与服务状态',
      httpStatus: 0,
      retryable: true,
    })
  }
  return parseEnvelope<T>(res)
}

export interface AgentApi {
  startRun(runId: string, taskId: string): Promise<ApiSuccess<Run>>
  getRun(runId: string): Promise<ApiSuccess<Run>>
  getTraces(runId: string): Promise<ApiSuccess<RunTracePage>>
}

const realAgentApi: AgentApi = {
  async startRun(runId, taskId) {
    return requestJson<Run>('/api/v1/runs', {
      method: 'POST',
      headers: supervisorHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ runId, taskId }),
    })
  },
  async getRun(runId) {
    return requestJson<Run>(`/api/v1/runs/${encodeURIComponent(runId)}`, {
      method: 'GET',
      headers: supervisorHeaders(),
    })
  },
  async getTraces(runId) {
    return requestJson<RunTracePage>(`/api/v1/runs/${encodeURIComponent(runId)}/traces`, {
      method: 'GET',
      headers: supervisorHeaders(),
    })
  },
}

export const agentApi: AgentApi = USE_MOCK ? mockAgentApi : realAgentApi

/** 仅 mock 模式可用：模拟主管审批通过，推进 Run 到 Completed。 */
export function simulateApproval(runId: string) {
  if (!USE_MOCK) {
    throw new ApiError({ code: 'FORBIDDEN', message: '模拟审批仅在 mock 模式可用', httpStatus: 403 })
  }
  return mockAgentApi.simulateApproval(runId)
}
