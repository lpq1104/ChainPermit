import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 统一接口契约 A1：CORS 默认放行 http://localhost:5173，开发端口固定。
export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    strictPort: true,
  },
})
