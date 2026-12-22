// AI 服务（6号）真实 HTTP 客户端（契约 A7）。请求经同源登录网关鉴权；
// 模型 / agent 凭据只留在后端。202 / COMMIT_TIMEOUT 映射为 pending，不得显示成功。

import { BASE_URLS, USE_MOCK } from './config'
import { requestJson } from './http'
import { mockAgentApi } from './mockAgent'
import { type ApiSuccess, type Run, type RunTracePage } from './types'

export interface AgentApi {
  startRun(runId: string, taskId: string): Promise<ApiSuccess<Run>>
  getRun(runId: string): Promise<ApiSuccess<Run>>
  getTraces(runId: string): Promise<ApiSuccess<RunTracePage>>
}

const realAgentApi: AgentApi = {
  async startRun(runId, taskId) {
    return requestJson<Run>(BASE_URLS.agent, '/api/v1/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId, taskId }),
    }, 'AI 服务')
  },
  async getRun(runId) {
    return requestJson<Run>(BASE_URLS.agent, `/api/v1/runs/${encodeURIComponent(runId)}`, {
      method: 'GET',
    }, 'AI 服务')
  },
  async getTraces(runId) {
    return requestJson<RunTracePage>(BASE_URLS.agent, `/api/v1/runs/${encodeURIComponent(runId)}/traces`, {
      method: 'GET',
    }, 'AI 服务')
  },
}

export async function latestRun(taskId: string) {
  if (USE_MOCK) return null
  const result = await requestJson<{ run: Run | null }>(BASE_URLS.agent,
    `/api/v1/tasks/${encodeURIComponent(taskId)}/run`, { method: 'GET' }, '比价服务')
  return result.data.run
}

export const agentApi: AgentApi = USE_MOCK ? mockAgentApi : realAgentApi
