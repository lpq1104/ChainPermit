// 采购服务（1号）真实 HTTP 客户端（契约 A4）。本轮接入 Task、Grant、Plan、
// 人工审批、显式发证、Operation 恢复及执行/订单查询；所有写操作使用主管会话令牌。

import { BASE_URLS, USE_MOCK } from './config'
import { requestJson, supervisorHeaders } from './http'
import { mockProcurementApi } from './mockProcurement'
import type {
  ApiSuccess, Approval, ExecutionResult, Grant, GrantInput, Operation, Order, Permit, Plan, Task, TaskInput,
} from './types'

export interface ProcurementApi {
  createTask(input: TaskInput): Promise<ApiSuccess<Task>>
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
  async createGrant(input) {
    return requestJson<Grant>(BASE_URLS.procurement, '/api/v1/grants', {
      method: 'POST',
      headers: supervisorHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(input),
    }, '采购服务')
  },
  async getGrant(grantId) {
    return requestJson<Grant>(BASE_URLS.procurement, `/api/v1/grants/${encodeURIComponent(grantId)}`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, '采购服务')
  },
  async revokeGrant(grantId) {
    return requestJson<Grant>(BASE_URLS.procurement, `/api/v1/grants/${encodeURIComponent(grantId)}/revoke`, {
      method: 'POST',
      headers: supervisorHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({}),
    }, '采购服务')
  },
  async getPlan(planId) {
    return requestJson<Plan>(BASE_URLS.procurement, `/api/v1/plans/${encodeURIComponent(planId)}`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, '采购服务')
  },
  async createApproval(approvalId, planId) {
    return requestJson<Approval>(BASE_URLS.procurement, '/api/v1/approvals', {
      method: 'POST',
      headers: supervisorHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ approvalId, planId }),
    }, '采购服务')
  },
  async getApproval(approvalId) {
    return requestJson<Approval>(BASE_URLS.procurement, `/api/v1/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, '采购服务')
  },
  async issuePermit(approvalId) {
    return requestJson<Permit>(BASE_URLS.procurement, `/api/v1/approvals/${encodeURIComponent(approvalId)}/permit`, {
      method: 'POST',
      headers: supervisorHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({}),
    }, '采购服务')
  },
  async getPermitByApproval(approvalId) {
    return requestJson<Permit>(BASE_URLS.procurement, `/api/v1/approvals/${encodeURIComponent(approvalId)}/permit`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, '采购服务')
  },
  async getPermit(permitId) {
    return requestJson<Permit>(BASE_URLS.procurement, `/api/v1/permits/${encodeURIComponent(permitId)}`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, '采购服务')
  },
  async revokePermit(permitId) {
    return requestJson<Permit>(BASE_URLS.procurement, `/api/v1/permits/${encodeURIComponent(permitId)}/revoke`, {
      method: 'POST',
      headers: supervisorHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({}),
    }, '采购服务')
  },
  async getOperation(operationId) {
    return requestJson<Operation>(BASE_URLS.procurement, `/api/v1/operations/${encodeURIComponent(operationId)}`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, '采购服务')
  },
  async getExecution(executionId) {
    return requestJson<ExecutionResult>(BASE_URLS.procurement, `/api/v1/executions/${encodeURIComponent(executionId)}`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, '采购服务')
  },
  async getOrder(orderId) {
    return requestJson<Order>(BASE_URLS.procurement, `/api/v1/orders/${encodeURIComponent(orderId)}`, {
      method: 'GET',
      headers: supervisorHeaders(),
    }, '采购服务')
  },
}

export const procurementApi: ProcurementApi = USE_MOCK ? mockProcurementApi : realProcurementApi
