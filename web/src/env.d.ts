/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_USE_MOCK?: string
  readonly VITE_PROCUREMENT_BASE_URL?: string
  readonly VITE_SUPPLIER_BASE_URL?: string
  readonly VITE_AUDIT_BASE_URL?: string
  readonly VITE_AGENT_BASE_URL?: string
  readonly VITE_SUPERVISOR_TOKEN?: string
  readonly VITE_SUPPLIER_TOKEN?: string
  readonly VITE_AUDITOR_TOKEN?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
