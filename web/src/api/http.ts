// 公共 HTTP 封套解析（契约 A3）：AI 服务与采购服务共用。
// 202 / COMMIT_TIMEOUT 映射为 pending，不得当作成功；错误信息不包含令牌或堆栈。

import { SESSION_TOKENS } from './config'
import { ApiError, type ApiFailure, type ApiSuccess } from './types'

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...extra,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

export function supervisorHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return authHeaders(SESSION_TOKENS.supervisor, extra)
}

export function supplierHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return authHeaders(SESSION_TOKENS.supplier, extra)
}

export function auditorHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return authHeaders(SESSION_TOKENS.auditor, extra)
}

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
  try {
    res = await fetch(`${base}${path}`, init)
  } catch {
    throw new ApiError({
      code: 'NETWORK_ERROR',
      message: `无法连接 ${service}，请检查 BASE_URL 与服务状态`,
      httpStatus: 0,
      retryable: true,
    })
  }
  return parseEnvelope<T>(res, service)
}
