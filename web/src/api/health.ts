import { sessionFetch } from './session'
// GET /health（契约 A8）：mock 模式返回标注 mock 的本地健康样例；real 模式直连各服务。
// /health 无需令牌（契约 A1），不携带 Authorization；连不上时明确报不可达，不用本地样例冒充服务结果。

import { BASE_URLS, USE_MOCK } from './config'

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

export async function fetchHealth(service: 'supplier' | 'audit'): Promise<{ ok: boolean; data: HealthResult | null; message?: string }> {
  if (USE_MOCK) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    return { ok: true, data: mockHealth(service) }
  }
  const base = service === 'supplier' ? BASE_URLS.supplier : BASE_URLS.audit
  try {
    const res = await sessionFetch(`${base}/health`, { method: 'GET' })
    const body = (await res.json().catch(() => null)) as { ok?: boolean; data?: HealthResult; error?: { message?: string } } | null
    if (res.ok && body?.ok && body.data) {
      return { ok: true, data: body.data }
    }
    // A8：503 关键依赖故障可携带 data，保留服务给出的依赖明细供页面展示
    if (res.status === 503 && body?.data) {
      return { ok: false, data: body.data, message: body.error?.message ?? '关键依赖故障' }
    }
    return { ok: false, data: null, message: `服务返回 HTTP ${res.status}，未采用该结果` }
  } catch {
    return { ok: false, data: null, message: '无法连接服务，请检查 BASE_URL 与服务状态' }
  }
}
