export const USE_MOCK = import.meta.env.VITE_USE_MOCK === 'true'

export const BASE_URLS = {
  procurement: '/gateway/procurement',
  supplier: '/gateway/supplier',
  audit: '/gateway/audit',
  agent: '/gateway/agent',
}
const agentIdentity = (import.meta.env.VITE_AGENT_IDENTITY || '').trim()
export const AGENT_IDENTITY = agentIdentity || (USE_MOCK ? 'mock:orgp-agent-01' : '')
