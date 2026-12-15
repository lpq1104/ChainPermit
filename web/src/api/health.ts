// GET /health（契约 A8）：mock 模式返回标注 mock 的本地健康样例；real 模式直连各服务。

import { BASE_URLS, SESSION_TOKENS, USE_MOCK } from './config'

export interface HealthDependency {
  status: 'UP' | 'DOWN' | 'NOT_CONFIGURED'
  message?: string
}

export interface HealthResult {
  service: 'procurement' | 'supplier' | 'audit' | 'agent'
  mode: 'mock' | 'real'
  dependencies: HealthDependency[]
}

function mockHealth(service: HealthResult['service']): HealthResult {
  return {
    service,
    mode: 'mock',
    dependencies: [
      { status: 'NOT_CONFIGURED', message: 'mock 模式：Fabric 未配置，不代表账本可用' },
    ],
  }
}

export async function fetchHealth(service: 'supplier' | 'audit'): Promise<{ ok: boolean; data: HealthResult; message?: string }> {
  if (USE_MOCK) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    return { ok: true, data: mockHealth(service) }
  }
  try {
    const token = service === 'supplier' ? SESSION_TOKENS.supplier : SESSION_TOKENS.auditor
    const res = await fetch(`${service === 'supplier' ? BASE_URLS.supplier : BASE_URLS.audit}/health`, {
      method: 'GET',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
    const body = (await res.json().catch(() => null)) as { ok?: boolean; data?: HealthResult } | null
    if (res.ok && body?.ok && body.data) {
      return { ok: true, data: body.data }
    }
    return { ok: false, data: mockHealth(service), message: `HTTP ${res.status}` }
  } catch {
    return { ok: false, data: mockHealth(service), message: '无法连接服务，请检查 BASE_URL' }
  }
}
