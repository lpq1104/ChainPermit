// 前端浏览器回归总入口：real 模式跑 202/重试场景，再 mock 模式跑主流程。
// 隔离约束：类型检查与构建用测试专用配置，Vite 只从临时 envDir 读 .env*，
// 产物写入临时 outDir，因此不会读取 web/.env，也不会覆盖 web/dist。
// 前置：web/ 已 npm install；本机有 Edge/Chrome（EDGE_PATH 可覆盖）；端口 4180–4182、4199、9333–9335 空闲。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { WEB_ROOT, startStatic } from './servers.mjs'

const outDir = join(tmpdir(), 'chainpermit-ui-dist')
const envDir = join(tmpdir(), 'chainpermit-ui-env')
const SENTINEL = 'chainpermit_env_dir_sentinel_ok'
const TEST_TOKEN = 'ui_regression_token_0001'
const TEST_AGENT_URL = 'http://127.0.0.1:4199'
const DEFAULT_PROCUREMENT_URL = 'http://localhost:3101'

const vueTsc = join(WEB_ROOT, 'node_modules', 'vue-tsc', 'bin', 'vue-tsc.js')
const viteBin = join(WEB_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
if (!existsSync(vueTsc) || !existsSync(viteBin)) {
  console.error('缺少前端依赖，请先在 web/ 执行 npm install')
  process.exit(1)
}

// 测试构建目录与 envDir 均为临时目录；哨兵 .env 只写在这里，
// 若它出现在产物中即证明该目录被当作 envDir，web/.env 不可能参与测试构建。
rmSync(outDir, { recursive: true, force: true })
rmSync(envDir, { recursive: true, force: true })
mkdirSync(envDir, { recursive: true })
writeFileSync(join(envDir, '.env'), `VITE_ENV_DIR_SENTINEL=${SENTINEL}\n`)
process.env.CHAINPERMIT_UI_OUT = outDir
process.env.CHAINPERMIT_UI_ENVDIR = envDir

const scenarios = [
  { label: 'real 模式：202 待查与刷新恢复', file: 'pending202.mjs', build: 'real' },
  { label: 'real 模式：待查操作号 / 重试 / 冲突 / 响应丢失', file: 'retry-202.mjs', build: null },
  { label: 'mock 模式：Task → Run → 只读 Plan', file: 'mock-flow.mjs', build: 'mock' },
]

const results = []
const distIndex = join(WEB_ROOT, 'dist', 'index.html')
const distSnapshot = () => (existsSync(distIndex) ? `${statSync(distIndex).size}:${statSync(distIndex).mtimeMs}` : 'absent')
const distBefore = distSnapshot()

function build(mode) {
  const env = { ...process.env, VITE_USE_MOCK: mode === 'real' ? 'false' : 'true' }
  if (mode === 'real') {
    // 仅用于本机 HTTP 替身的占位值，不是任何真实服务凭据。
    env.VITE_AGENT_BASE_URL = TEST_AGENT_URL
    env.VITE_PROCUREMENT_BASE_URL = TEST_AGENT_URL
    env.VITE_SUPERVISOR_TOKEN = TEST_TOKEN
  }
  console.log(`\n== 构建（${mode}，输出 ${outDir}）==`)
  const check = spawnSync(process.execPath, [vueTsc, '-b'], { cwd: WEB_ROOT, env, stdio: 'inherit' })
  if (check.status !== 0) return false
  const bundle = spawnSync(process.execPath, [viteBin, 'build', '--config', 'test/ui/vite.test.config.mjs'], {
    cwd: WEB_ROOT, env, stdio: 'inherit',
  })
  return bundle.status === 0
}

function bundleText() {
  return readdirSync(outDir, { recursive: true })
    .filter((f) => typeof f === 'string' && /\.(js|css|html)$/.test(f))
    .map((f) => readFileSync(join(outDir, f), 'utf8'))
    .join('\n')
}

/** 静态服务只应返回测试产物：用原始请求行验证目录穿越被拒绝。 */
async function staticGuardCheck() {
  const srv = await startStatic(outDir, 4183)
  const rawGet = (path) => new Promise((resolveLine) => {
    const sock = connect(4183, '127.0.0.1', () => {
      sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)
    })
    let data = ''
    sock.on('data', (c) => { data += c })
    sock.on('end', () => resolveLine(data.split('\r\n')[0]))
    sock.on('error', (err) => resolveLine(`ERR ${err.message}`))
  })
  const lines = []
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/assets/../../package.json']) {
    lines.push(await rawGet(path))
  }
  const index = await rawGet('/supervisor')
  await srv.close()
  return lines.every((line) => /HTTP\/1\.1 (403|404)/.test(line)) && /HTTP\/1\.1 200/.test(index)
}

for (const scenario of scenarios) {
  if (scenario.build && !build(scenario.build)) {
    console.error('构建失败，终止回归')
    process.exit(1)
  }
  if (scenario.build === 'real') {
    const text = bundleText()
    results.push({ label: '隔离自检：测试配置生效', ok: text.includes(SENTINEL) })
    results.push({ label: '隔离自检：使用显式测试地址与占位令牌', ok: text.includes(TEST_AGENT_URL) && text.includes(TEST_TOKEN) && !text.includes(DEFAULT_PROCUREMENT_URL) })
    results.push({ label: '隔离自检：静态服务拒绝目录穿越', ok: await staticGuardCheck() })
  }
  console.log(`\n== ${scenario.label} ==`)
  const run = spawnSync(process.execPath, [fileURLToPath(new URL(scenario.file, import.meta.url))], { stdio: 'inherit' })
  results.push({ label: scenario.label, ok: run.status === 0 })
}

results.push({ label: '隔离自检：web/dist 未被测试构建覆盖', ok: distSnapshot() === distBefore })

const failed = results.filter((r) => !r.ok)
console.log('\n== 汇总 ==')
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.label}`)
process.exit(failed.length ? 1 : 0)
