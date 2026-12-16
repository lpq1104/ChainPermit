// 前端浏览器回归总入口：先 real 模式构建跑 202/重试场景，再 mock 构建跑主流程。
// 前置：web/ 已安装依赖；本机有 Edge/Chrome（EDGE_PATH 可覆盖）；端口 4180–4182、4199、9333–9335 可用。
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { WEB_ROOT } from './servers.mjs'

const scenarios = [
  {
    label: 'real 模式：202 待查与刷新恢复',
    file: 'pending202.mjs',
    build: { VITE_USE_MOCK: 'false' },
  },
  {
    label: 'real 模式：重试保留操作号 / 409 清理',
    file: 'retry-202.mjs',
    build: null, // 复用上一个 real 构建
  },
  {
    label: 'mock 模式：Task → Run → 只读 Plan',
    file: 'mock-flow.mjs',
    build: {},
  },
]

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const results = []

for (const scenario of scenarios) {
  if (scenario.build) {
    const env = {
      ...process.env,
      VITE_USE_MOCK: scenario.build.VITE_USE_MOCK ?? 'true',
      VITE_AGENT_BASE_URL: 'http://127.0.0.1:4199',
      VITE_PROCUREMENT_BASE_URL: 'http://127.0.0.1:4199',
      // 仅用于本机 HTTP 替身的占位令牌，不是任何真实服务凭据。
      VITE_SUPERVISOR_TOKEN: 'ui_regression_token_0001',
    }
    if (scenario.build.VITE_USE_MOCK !== 'false') {
      delete env.VITE_AGENT_BASE_URL
      delete env.VITE_PROCUREMENT_BASE_URL
      delete env.VITE_SUPERVISOR_TOKEN
    }
    console.log(`\n== 构建（VITE_USE_MOCK=${env.VITE_USE_MOCK}）==`)
    const build = spawnSync(npm, ['run', 'build'], { cwd: WEB_ROOT, env, stdio: 'inherit', shell: true })
    if (build.status !== 0) {
      console.error('构建失败，终止回归')
      process.exit(1)
    }
  }
  console.log(`\n== ${scenario.label} ==`)
  const run = spawnSync(process.execPath, [fileURLToPath(new URL(scenario.file, import.meta.url))], {
    stdio: 'inherit',
  })
  results.push({ label: scenario.label, ok: run.status === 0 })
}

const failed = results.filter((r) => !r.ok)
console.log('\n== 汇总 ==')
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.label}`)
process.exit(failed.length ? 1 : 0)
