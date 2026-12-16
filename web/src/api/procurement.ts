// 采购服务（1号）真实 HTTP 客户端（契约 A4）。本轮只接入 Task 创建/查询与 Plan 查询；
// 审批、发证与消费不在本轮范围。浏览器使用主管会话令牌。

import { BASE_URLS, USE_MOCK } from './config'
import { requestJson, supervisorHeaders } from './http'
import { mockProcurementApi } from './mockProcurement'
import type { ApiSuccess, Plan, Task, TaskInput } from './types'

export interface ProcurementApi {
  createTask(input: TaskInput): Promise<ApiSuccess<Task>>
  getTask(taskId: string): Promise<ApiSuccess<Task>>
  getPlan(planId: string): Promise<ApiSuccess<Plan>>
}

const realProcurementApi: ProcurementApi = {
  async createTask(input) {
    return requestJson<Task>(BASE_URLS.procurement, '/api/v1/tasks', {
      method: 'POST',
      headers: supervisorHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(input),
    }, '采购服务')
  },
  async getTask(taskId) {
    return requestJson<Task>(BASE_URLS.procurement, `/api/v1/tasks/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, '采购服务')
  },
  async getPlan(planId) {
    return requestJson<Plan>(BASE_URLS.procurement, `/api/v1/plans/${encodeURIComponent(planId)}`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, '采购服务')
  },
}

export const procurementApi: ProcurementApi = USE_MOCK ? mockProcurementApi : realProcurementApi
