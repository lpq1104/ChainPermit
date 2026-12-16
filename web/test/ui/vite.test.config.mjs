// 测试专用构建配置：Vite 只从临时 envDir 读取 .env*，产物写入独立目录，
// 因此测试构建不会读取 web/.env，也不会覆盖 web/dist（本地联调产物）。
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { defineConfig, mergeConfig } from 'vite'
import base from '../../vite.config'

const outDir = process.env.CHAINPERMIT_UI_OUT || join(tmpdir(), 'chainpermit-ui-dist')
const envDir = process.env.CHAINPERMIT_UI_ENVDIR || join(tmpdir(), 'chainpermit-ui-env')

mkdirSync(outDir, { recursive: true })
mkdirSync(envDir, { recursive: true })

export default mergeConfig(base, defineConfig({
  envDir,
  build: { outDir, emptyOutDir: true },
}))
