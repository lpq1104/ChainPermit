// 测试专用构建配置：Vite 只从调用方指定的临时 envDir 读取 .env*，产物写入独立目录，
// 因此测试构建不会读取 web/.env，也不会覆盖 web/dist（本地联调产物）。
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, mergeConfig } from 'vite'
import base from '../../vite.config'

const outDir = process.env.CHAINPERMIT_UI_OUT
const envDir = process.env.CHAINPERMIT_UI_ENVDIR

// 缺少显式目录时直接失败：回退到固定目录会让并行运行互相覆盖，也容易误用本地配置。
if (!outDir || !envDir) {
  throw new Error('测试构建缺少 CHAINPERMIT_UI_OUT / CHAINPERMIT_UI_ENVDIR，请用 npm run test:ui 调用')
}
if (resolve(outDir) === resolve(fileURLToPath(new URL('../../dist', import.meta.url)))) {
  throw new Error('测试构建输出目录不能是 web/dist，请使用独立临时目录')
}

mkdirSync(outDir, { recursive: true })
mkdirSync(envDir, { recursive: true })

export default defineConfig((configEnv) => mergeConfig(base(configEnv), {
  envDir,
  build: { outDir, emptyOutDir: true },
}))
