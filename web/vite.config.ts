import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', 'VITE_')
  return {
    plugins: [vue()],
    envPrefix: [],
    define: {
      'import.meta.env.VITE_USE_MOCK': JSON.stringify(env.VITE_USE_MOCK ?? 'false'),
      'import.meta.env.VITE_AGENT_IDENTITY': JSON.stringify(env.VITE_AGENT_IDENTITY ?? ''),
    },
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        '/auth': 'http://127.0.0.1:3100',
        '/gateway': 'http://127.0.0.1:3100',
      },
    },
  }
})
