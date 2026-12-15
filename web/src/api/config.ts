// 四个服务 BASE_URL 独立配置（契约 A1）。默认值仅用于本机开发，跨机器部署用 .env 覆盖。
export const USE_MOCK = import.meta.env.VITE_USE_MOCK !== 'false'

export const BASE_URLS = {
  procurement: import.meta.env.VITE_PROCUREMENT_BASE_URL || 'http://localhost:3101',
  supplier: import.meta.env.VITE_SUPPLIER_BASE_URL || 'http://localhost:3102',
  audit: import.meta.env.VITE_AUDIT_BASE_URL || 'http://localhost:3103',
  agent: import.meta.env.VITE_AGENT_BASE_URL || 'http://localhost:3104',
}

// 浏览器只配置会话令牌；agent / 模型凭据只留在后端，前端永不持有。
function token(name: 'VITE_SUPERVISOR_TOKEN' | 'VITE_SUPPLIER_TOKEN' | 'VITE_AUDITOR_TOKEN') {
  return (import.meta.env[name] || '').trim()
}

export const SESSION_TOKENS = {
  supervisor: token('VITE_SUPERVISOR_TOKEN'),
  supplier: token('VITE_SUPPLIER_TOKEN'),
  auditor: token('VITE_AUDITOR_TOKEN'),
}
