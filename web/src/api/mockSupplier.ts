// 供应商服务（5号）mock 适配器：覆盖本轮 GET 订单与 POST 确认（契约 A5）。
// 样例取自契约 C10；快捷编号 demo01_order 只在 mock 可用，真实服务只接受完整 orderId。
// 确认结果存在 localStorage，刷新后按原 ID 恢复；不代表链上 ConfirmOrder 已执行。

import { ApiError, type ApiSuccess, type Operation, type Order, type SupplierOrderView } from './types'

const STORAGE_KEY = 'chainpermit.mock.supplier.v1'
const SHORTCUT_ORDER_ID = 'demo01_order'
export const MOCK_SUPPLIER_ORDER_ID = 'o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4'
const SUPPLIER_IDENTITY = 'x509::CN=orgs-supplier-01::CN=orgs-ca'

const SAMPLE_ORDER: Order = {
  schemaVersion: 1,
  orderId: MOCK_SUPPLIER_ORDER_ID,
  executionId: 'e_785863373cab6eedf90f6ad1a0bd3d9e9b89870c92ae757709280f939d688077',
  permitId: 'p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6',
  supplierId: 'supplier_01',
  planSnapshot: {
    schemaVersion: 1,
    taskId: 'demo01_task',
    grantId: 'demo01_grant',
    quoteId: 'quote_C',
    quoteVersion: 'v1',
    supplierId: 'supplier_01',
    productId: 'keyboard',
    quantity: 10,
    unitPrice: 19000,
    amount: 190000,
    deliveryDays: 2,
    warrantyMonths: 24,
  },
  planHash: 'da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46',
  amount: 190000,
  status: 'PendingSupplier',
  supplierConfirmation: null,
  createTxId: 'example_consume_tx',
}

function load(): Record<string, Order> {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<string, Order>
  } catch {
    return {}
  }
}

function persist(orders: Record<string, Order>) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(orders))
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function resolveOrderId(input: string): string {
  return input === SHORTCUT_ORDER_ID ? MOCK_SUPPLIER_ORDER_ID : input
}

function notFound(): never {
  throw new ApiError({ code: 'NOT_FOUND', message: '查无该订单（mock 仅含样例订单）', httpStatus: 404 })
}

function currentOrder(orders: Record<string, Order>, orderId: string): Order {
  const stored = orders[orderId]
  if (stored) return stored
  if (orderId === MOCK_SUPPLIER_ORDER_ID) return structuredClone(SAMPLE_ORDER)
  return notFound()
}

export const mockSupplierApi = {
  async getOrder(orderId: string): Promise<ApiSuccess<SupplierOrderView>> {
    const id = resolveOrderId(orderId)
    const orders = load()
    const order = currentOrder(orders, id)
    orders[id] = order
    persist(orders)
    return {
      ok: true,
      data: {
        order,
        verification: { sourceOrg: 'OrgS', peerAlias: 'mock-orgs', checkedAt: new Date().toISOString() },
      },
      meta: { mode: 'mock' },
    }
  },

  async confirmOrder(orderId: string): Promise<ApiSuccess<Order>> {
    const id = resolveOrderId(orderId)
    const orders = load()
    const current = currentOrder(orders, id)
    if (current.status === 'Confirmed') {
      // 重复确认返回原结果，不生成第二个 confirmationId（契约 A5 幂等）。
      orders[id] = current
      persist(orders)
      return { ok: true, data: current, replayed: true, meta: { mode: 'mock' } }
    }
    const confirmTxId = 'mock_confirm_tx'
    const next: Order = {
      ...current,
      status: 'Confirmed',
      lastTxId: confirmTxId,
      supplierConfirmation: {
        confirmationId: `c_${await sha256Hex(id)}`,
        supplierIdentity: SUPPLIER_IDENTITY,
        confirmTxId,
      },
    }
    orders[id] = next
    persist(orders)
    return {
      ok: true,
      data: next,
      operationId: 'op_confirm',
      transaction: { txId: confirmTxId, status: 'VALID', validationCode: 'VALID' },
      meta: { mode: 'mock' },
    }
  },

  /** mock 的确认同步完成、不会产生待查操作，因此没有可按操作号恢复的记录。 */
  async getOperation(operationId: string): Promise<ApiSuccess<Operation>> {
    throw new ApiError({
      code: 'NOT_FOUND',
      message: `mock 不产生待查操作（${operationId}）`,
      httpStatus: 404,
    })
  },
}