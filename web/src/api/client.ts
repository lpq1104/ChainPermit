// AI 服务（6号）真实 HTTP 客户端（契约 A7）。浏览器使用主管会话令牌；
// 模型 / agent 凭据只留在后端。202 / COMMIT_TIMEOUT 映射为 pending，不得显示成功。

import { BASE_URLS, USE_MOCK } from './config'
import { requestJson, supervisorHeaders } from './http'
import { mockAgentApi } from './mockAgent'
import { ApiError, type ApiSuccess, type Run, type RunTracePage } from './types'

export interface AgentApi {
  startRun(runId: string, taskId: string): Promise<ApiSuccess<Run>>
  getRun(runId: string): Promise<ApiSuccess<Run>>
  getTraces(runId: string): Promise<ApiSuccess<RunTracePage>>
}

const realAgentApi: AgentApi = {
  async startRun(runId, taskId) {
    return requestJson<Run>(BASE_URLS.agent, '/api/v1/runs', {
      method: 'POST',
      headers: supervisorHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ runId, taskId }),
    }, 'AI 服务')
  },
  async getRun(runId) {
    return requestJson<Run>(BASE_URLS.agent, `/api/v1/runs/${encodeURIComponent(runId)}`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, 'AI 服务')
  },
  async getTraces(runId) {
    return requestJson<RunTracePage>(BASE_URLS.agent, `/api/v1/runs/${encodeURIComponent(runId)}/traces`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, 'AI 服务')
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
