// 供应商服务（5号）客户端（契约 A5）：查询订单、确认接单与按原操作号查询待查结果。
// 确认属于业务写操作，按钮与查询分离；页面不展示令牌或私钥。

import { BASE_URLS, USE_MOCK } from './config'
import { requestJson, supplierHeaders } from './http'
import { mockSupplierApi } from './mockSupplier'
import { ApiError, isOrderStatus, type ApiSuccess, type Operation, type Order, type SupplierOrderView } from './types'

export interface SupplierApi {
  getOrder(orderId: string): Promise<ApiSuccess<SupplierOrderView>>
  confirmOrder(orderId: string): Promise<ApiSuccess<Order>>
  /** 确认返回 202/UNKNOWN 后按原操作号查询；只用供应商自己的会话，不代查他人操作。 */
  getOperation(operationId: string): Promise<ApiSuccess<Operation>>
}

/** 外部响应不符合契约时按响应异常处理：不交给页面当作本单结果，也不解除待查占位。 */
function responseMismatch(message: string): never {
  throw new ApiError({ code: 'RESPONSE_MISMATCH', message, httpStatus: 502, retryable: true })
}

/**
 * 契约 A5：供应商服务的响应必须指向本次请求的订单。
 * 校验放在 API 边界，查询、刷新恢复与待查核对走同一处，避免错单结果被页面采纳。
 */
function assertOrderOf(order: Order | undefined, orderId: string, expectConfirmed: boolean): void {
  if (!order) responseMismatch(`响应缺少订单数据，无法确认订单 ${orderId} 的结果`)
  if (order.orderId !== orderId) responseMismatch(`返回的订单号 ${order.orderId} 与原订单 ${orderId} 不一致`)
  if (expectConfirmed && order.status !== 'Confirmed') {
    responseMismatch(`确认响应的业务状态为 ${String(order.status)}，不是 Confirmed`)
  }
  if (!expectConfirmed && !isOrderStatus(order.status)) {
    responseMismatch(`返回的订单状态 ${String(order.status)} 不在契约取值内`)
  }
}

const realSupplierApi: SupplierApi = {
  async getOrder(orderId) {
    const res = await requestJson<SupplierOrderView>(
      BASE_URLS.supplier,
      `/api/v1/orders/${encodeURIComponent(orderId)}`,
      { method: 'GET', headers: supplierHeaders() },
      '供应商服务',
    )
    assertOrderOf(res.data?.order, orderId, false)
    return res
  },
  async confirmOrder(orderId) {
    const res = await requestJson<Order>(
      BASE_URLS.supplier,
      `/api/v1/orders/${encodeURIComponent(orderId)}/confirm`,
      { method: 'POST', headers: supplierHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      '供应商服务',
    )
    assertOrderOf(res.data as Order | undefined, orderId, true)
    return res
  },
  async getOperation(operationId) {
    return requestJson<Operation>(
      BASE_URLS.supplier,
      `/api/v1/operations/${encodeURIComponent(operationId)}`,
      { method: 'GET', headers: supplierHeaders() },
      '供应商服务',
    )
  },
}

export const supplierApi: SupplierApi = USE_MOCK ? mockSupplierApi : realSupplierApi