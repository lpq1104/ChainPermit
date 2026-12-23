// 采购服务（1号）真实 HTTP 客户端（契约 A4）。本轮接入 Task、Grant、Plan、
// 人工审批、显式发证、Operation 恢复及执行/订单查询；写操作由网关校验主管会话。

import { BASE_URLS, USE_MOCK } from './config'
import { requestJson } from './http'
import { mockProcurementApi } from './mockProcurement'
import type {
  ApiSuccess, Approval, ExecutionResult, Grant, GrantInput, Operation, Order, Permit, Plan, Task, TaskInput,
} from './types'

export interface ProcurementApi {
  createTask(input: TaskInput, edit?: boolean): Promise<ApiSuccess<Task>>
  getTask(taskId: string): Promise<ApiSuccess<Task>>
  createGrant(input: GrantInput): Promise<ApiSuccess<Grant>>
  getGrant(grantId: string): Promise<ApiSuccess<Grant>>
  revokeGrant(grantId: string): Promise<ApiSuccess<Grant>>
  getPlan(planId: string): Promise<ApiSuccess<Plan>>
  createApproval(approvalId: string, planId: string): Promise<ApiSuccess<Approval>>
  getApproval(approvalId: string): Promise<ApiSuccess<Approval>>
  issuePermit(approvalId: string): Promise<ApiSuccess<Permit>>
  getPermitByApproval(approvalId: string): Promise<ApiSuccess<Permit>>
  getPermit(permitId: string): Promise<ApiSuccess<Permit>>
  revokePermit(permitId: string): Promise<ApiSuccess<Permit>>
  getOperation(operationId: string): Promise<ApiSuccess<Operation>>
  getExecution(executionId: string): Promise<ApiSuccess<ExecutionResult>>
  getOrder(orderId: string): Promise<ApiSuccess<Order>>
}

const realProcurementApi: ProcurementApi = {
  async createTask(input, edit = false) {
    return requestJson<Task>(BASE_URLS.procurement, '/api/v1/tasks' + (edit ? '/'+encodeURIComponent(input.taskId)+'/edit' : ''), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }, '采购服务')
  },
  async getTask(taskId) {
    return requestJson<Task>(BASE_URLS.procurement, `/api/v1/tasks/${encodeURIComponent(taskId)}`, {
      method: 'GET',
    }, '采购服务')
  },
  async createGrant(input) {
    return requestJson<Grant>(BASE_URLS.procurement, '/api/v1/grants', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }, '采购服务')
  },
  async getGrant(grantId) {
    return requestJson<Grant>(BASE_URLS.procurement, `/api/v1/grants/${encodeURIComponent(grantId)}`, {
      method: 'GET',
    }, '采购服务')
  },
  async revokeGrant(grantId) {
    return requestJson<Grant>(BASE_URLS.procurement, `/api/v1/grants/${encodeURIComponent(grantId)}/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }, '采购服务')
  },
  async getPlan(planId) {
    return requestJson<Plan>(BASE_URLS.procurement, `/api/v1/plans/${encodeURIComponent(planId)}`, {
      method: 'GET',
    }, '采购服务')
  },
  async createApproval(approvalId, planId) {
    return requestJson<Approval>(BASE_URLS.procurement, '/api/v1/approvals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvalId, planId }),
    }, '采购服务')
  },
  async getApproval(approvalId) {
    return requestJson<Approval>(BASE_URLS.procurement, `/api/v1/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'GET',
    }, '采购服务')
  },
  async issuePermit(approvalId) {
    return requestJson<Permit>(BASE_URLS.procurement, `/api/v1/approvals/${encodeURIComponent(approvalId)}/permit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }, '采购服务')
  },
  async getPermitByApproval(approvalId) {
    return requestJson<Permit>(BASE_URLS.procurement, `/api/v1/approvals/${encodeURIComponent(approvalId)}/permit`, {
      method: 'GET',
    }, '采购服务')
  },
  async getPermit(permitId) {
    return requestJson<Permit>(BASE_URLS.procurement, `/api/v1/permits/${encodeURIComponent(permitId)}`, {
      method: 'GET',
    }, '采购服务')
  },
  async revokePermit(permitId) {
    return requestJson<Permit>(BASE_URLS.procurement, `/api/v1/permits/${encodeURIComponent(permitId)}/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }, '采购服务')
  },
  async getOperation(operationId) {
    return requestJson<Operation>(BASE_URLS.procurement, `/api/v1/operations/${encodeURIComponent(operationId)}`, {
      method: 'GET',
    }, '采购服务')
  },
  async getExecution(executionId) {
    return requestJson<ExecutionResult>(BASE_URLS.procurement, `/api/v1/executions/${encodeURIComponent(executionId)}`, {
      method: 'GET',
    }, '采购服务')
  },
  async getOrder(orderId) {
    return requestJson<Order>(BASE_URLS.procurement, `/api/v1/orders/${encodeURIComponent(orderId)}`, {
      method: 'GET',
    }, '采购服务')
  },
}

export function deleteTask(id: string) {
  return requestJson<{taskId:string;archived:boolean}>(BASE_URLS.procurement,
    '/api/v1/tasks/'+encodeURIComponent(id)+'/delete',
    {method:'POST',headers:{'Content-Type':'application/json'},body:'{}'},'采购服务')
}

export const procurementApi: ProcurementApi = USE_MOCK ? mockProcurementApi : realProcurementApi
