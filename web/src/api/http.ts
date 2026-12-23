// 公共 HTTP 封套解析（契约 A3）：AI 服务与采购服务共用。
// 202 / COMMIT_TIMEOUT 映射为 pending，不得当作成功；错误信息不包含令牌或堆栈。

import { flushContext, sessionEpoch, sessionFetch, sessionPageEpoch, sessionStale } from './session'
import { ApiError, type ApiFailure, type ApiSuccess } from './types'

export async function parseEnvelope<T>(res: Response, service: string): Promise<ApiSuccess<T>> {
  const body = (await res.json().catch(() => null)) as ApiSuccess<T> | ApiFailure | null
  if (res.ok && body && body.ok === true) {
    return body
  }
  const failure = body && body.ok === false ? body : null
  const pending = res.status === 202 || failure?.error.code === 'COMMIT_TIMEOUT'
  throw new ApiError({
    code: failure?.error.code ?? 'INTERNAL_ERROR',
    message: failure?.error.message ?? `${service} 返回 HTTP ${res.status}`,
    httpStatus: res.status,
    retryable: failure?.error.retryable ?? false,
    pending,
    operationId: failure?.operationId ?? failure?.recovery?.operationId,
    transaction: failure?.transaction,
    recovery: failure?.recovery,
  })
}

export async function requestJson<T>(base: string, path: string, init: RequestInit, service: string): Promise<ApiSuccess<T>> {
  let res: Response
  const epoch = sessionEpoch()
  const page = sessionPageEpoch()
  const ensureCurrent = () => {
    if (sessionStale(epoch, page)) {
      throw new ApiError({ code: 'SESSION_CHANGED', message: '页面或登录状态已变化，请刷新后查看', httpStatus: 401, retryable: false })
    }
  }
  try {
    if (init.method === 'POST') await flushContext()
    ensureCurrent()
    res = await sessionFetch(`${base}${path}`, init)
  } catch (err) {
    ensureCurrent()
    if (err instanceof ApiError) throw err
    throw new ApiError({
      code: 'NETWORK_ERROR',
      message: `无法连接 ${service}，请检查 BASE_URL 与服务状态`,
      httpStatus: 0,
      retryable: true,
    })
  }
  try {
    ensureCurrent()
    return await parseEnvelope<T>(res, service)
  } finally {
    // JSON 解析期间也可能离页，旧成功和失败封套均须丢弃。
    ensureCurrent()
  }
}
