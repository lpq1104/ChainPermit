// 供应商服务（5号）客户端（契约 A5）：查询订单并确认接单。
// 确认属于业务写操作，按钮与查询分离；页面不展示令牌或私钥。

import { BASE_URLS, USE_MOCK } from './config'
import { requestJson, supplierHeaders } from './http'
import { mockSupplierApi } from './mockSupplier'
import type { ApiSuccess, Order, SupplierOrderView } from './types'

export interface SupplierApi {
  getOrder(orderId: string): Promise<ApiSuccess<SupplierOrderView>>
  confirmOrder(orderId: string): Promise<ApiSuccess<Order>>
}

const realSupplierApi: SupplierApi = {
  async getOrder(orderId) {
    return requestJson<SupplierOrderView>(
      BASE_URLS.supplier,
      `/api/v1/orders/${encodeURIComponent(orderId)}`,
      { method: 'GET', headers: supplierHeaders() },
      '供应商服务',
    )
  },
  async confirmOrder(orderId) {
    return requestJson<Order>(
      BASE_URLS.supplier,
      `/api/v1/orders/${encodeURIComponent(orderId)}/confirm`,
      { method: 'POST', headers: supplierHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      '供应商服务',
    )
  },
}

export const supplierApi: SupplierApi = USE_MOCK ? mockSupplierApi : realSupplierApi