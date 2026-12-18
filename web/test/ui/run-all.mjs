// 前端浏览器回归总入口：real 模式跑 202/重试与供应商/审计场景，再 mock 模式跑主流程。
// 隔离约束：每次运行在临时目录下自建独享的 out/env 目录，Vite 只从该 envDir 读 .env*，
// 产物写入该 outDir；不读取 web/.env，不覆盖 web/dist，运行结束清理临时目录。
// 前置：web/ 已 npm install；本机有 Edge/Chrome（EDGE_PATH 可覆盖）；端口 4180–4185、4197–4199、9333–9337 空闲。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { WEB_ROOT, TEST_TOKENS, TEST_AGENT_IDENTITY, startStatic } from './servers.mjs'

const SENTINEL = 'chainpermit_env_dir_sentinel_ok'
const TEST_TOKEN_LIST = Object.values(TEST_TOKENS)
const TEST_AGENT_URL = 'http://127.0.0.1:4199'
const TEST_PROCUREMENT_URL = 'http://127.0.0.1:4198'
const TEST_SUPPLIER_URL = 'http://127.0.0.1:4197'
const TEST_AUDIT_URL = 'http://127.0.0.1:4197'
const DEFAULT_PROCUREMENT_URL = 'http://localhost:3101'
const GUARD_PORT = 4183
const OUTSIDE_SECRET = 'outside_root_fixture_must_not_be_served'

// 负向自检开关：仅用于验证“构建失败时总入口退出非零”；正常回归始终使用固定的测试配置。
const SELF_CHECK = process.env.CHAINPERMIT_UI_SELFCHECK || ''
const TEST_VITE_CONFIG = 'test/ui/vite.test.config.mjs'
const NEGATIVE_VITE_CONFIG = 'test/ui/fixtures/build-fail.config.mjs'
const viteConfig = SELF_CHECK === 'build-fail' ? NEGATIVE_VITE_CONFIG : TEST_VITE_CONFIG

// 依赖检查与 dist 快照都放在创建临时目录之前：早退时不留空目录。
const vueTsc = join(WEB_ROOT, 'node_modules', 'vue-tsc', 'bin', 'vue-tsc.js')
const viteBin = join(WEB_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
if (!existsSync(vueTsc) || !existsSync(viteBin)) {
  console.error('缺少前端依赖，请先在 web/ 执行 npm install')
  process.exit(1)
}

/** web/dist 的内容快照：文件清单 + 摘要，避免只看 mtime 漏掉内容变化。 */
function distSnapshot() {
  const dist = join(WEB_ROOT, 'dist')
  if (!existsSync(dist)) return 'absent'
  const hash = createHash('sha256')
  for (const rel of readdirSync(dist, { recursive: true }).map(String).sort()) {
    const full = join(dist, rel)
    const s = statSync(full)
    hash.update(`${rel}:${s.isDirectory() ? 'dir' : s.size}\n`)
    if (s.isFile()) hash.update(readFileSync(full))
  }
  return hash.digest('hex')
}

const distBefore = distSnapshot()

const runRoot = mkdtempSync(join(tmpdir(), 'chainpermit-ui-'))
const dirs = {
  real: { out: join(runRoot, 'dist-real'), env: join(runRoot, 'env-real') },
  mock: { out: join(runRoot, 'dist-mock'), env: join(runRoot, 'env-mock') },
}

/** 每个模式独立的 envDir：写入哨兵 .env，产物若含哨兵即证明该目录被当作 envDir。 */
function prepareEnvDir(mode) {
  const { env } = dirs[mode]
  rmSync(env, { recursive: true, force: true })
  mkdirSync(env, { recursive: true })
  writeFileSync(join(env, '.env'), `VITE_ENV_DIR_SENTINEL=${SENTINEL}\n`)
}

/**
 * 构建用环境：先剔除调用方 shell 继承的 VITE_*（可能来自本机 .env 导出），
 * 再只注入显式测试值，保证测试构建不夹带真实地址或令牌。
 */
function testEnv(mode) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('VITE_')))
  env.VITE_USE_MOCK = mode === 'real' ? 'false' : 'true'
  if (mode === 'real') {
    env.VITE_AGENT_BASE_URL = TEST_AGENT_URL
    env.VITE_PROCUREMENT_BASE_URL = TEST_PROCUREMENT_URL
    env.VITE_SUPPLIER_BASE_URL = TEST_SUPPLIER_URL
    env.VITE_AUDIT_BASE_URL = TEST_AUDIT_URL
    env.VITE_SUPERVISOR_TOKEN = TEST_TOKENS.supervisor
    env.VITE_SUPPLIER_TOKEN = TEST_TOKENS.supplier
    env.VITE_AUDITOR_TOKEN = TEST_TOKENS.auditor
    env.VITE_AGENT_IDENTITY = TEST_AGENT_IDENTITY
  }
  env.CHAINPERMIT_UI_OUT = dirs[mode].out
  env.CHAINPERMIT_UI_ENVDIR = dirs[mode].env
  return env
}

const scenarios = [
  { label: 'real 模式：202 待查与刷新恢复', file: 'pending202.mjs', mode: 'real' },
  { label: 'real 模式：待查操作号 / 重试 / 冲突 / 响应丢失', file: 'retry-202.mjs', mode: 'real' },
  { label: 'real 模式：主管主流程（Grant / 审批发证分离 / 待查恢复 / 执行订单）', file: 'supervisor-flow-real.mjs', mode: 'real' },
  { label: 'real 模式：主管采购待查与 INVALID', file: 'supervisor-pending-real.mjs', mode: 'real' },
  { label: 'real 模式：主管 Grant / Permit 撤销', file: 'revoke-real.mjs', mode: 'real' },
  { label: 'real 模式：供应商确认与审计核验', file: 'supplier-audit-real.mjs', mode: 'real' },
  { label: 'mock 模式：Task → Grant → Run → Plan → 审批发证 → 执行订单', file: 'mock-flow.mjs', mode: 'mock' },
  { label: 'mock 模式：主管 Grant / Permit 撤销', file: 'revoke-mock.mjs', mode: 'mock' },
  { label: 'mock 模式：供应商确认与审计核验', file: 'supplier-audit.mjs', mode: 'mock' },
]

const results = []

function build(mode) {
  prepareEnvDir(mode)
  const env = testEnv(mode)
  console.log(`\n== 构建（${mode}，输出 ${dirs[mode].out}）==`)
  const check = spawnSync(process.execPath, [vueTsc, '-b'], { cwd: WEB_ROOT, env, stdio: 'inherit' })
  if (check.status !== 0) return false
  const bundle = spawnSync(process.execPath, [viteBin, 'build', '--config', viteConfig], {
    cwd: WEB_ROOT, env, stdio: 'inherit',
  })
  return bundle.status === 0
}

function bundleText(mode) {
  return readdirSync(dirs[mode].out, { recursive: true })
    .filter((f) => typeof f === 'string' && /\.(js|css|html)$/.test(f))
    .map((f) => readFileSync(join(dirs[mode].out, f), 'utf8'))
    .join('\n')
}

/**
 * 静态服务只应提供测试产物：用根外 fixture 验证越界路径、坏编码与符号链接都不被读取，
 * 同时确认根内资产与 SPA 回退可用。
 */
async function staticGuardCheck() {
  const guardRoot = join(runRoot, 'guard-dist')
  mkdirSync(join(guardRoot, 'assets'), { recursive: true })
  writeFileSync(join(guardRoot, 'index.html'), '<!doctype html><title>guard</title>')
  writeFileSync(join(guardRoot, 'assets', 'app.js'), 'export const ok = 1\n')
  const secret = join(runRoot, 'outside-secret.json')
  writeFileSync(secret, JSON.stringify({ secret: OUTSIDE_SECRET }))
  // 根内符号链接指向根外文件：服务若跟随链接就会泄漏，用于验证实际路径校验。
  const link = join(guardRoot, 'linked.json')
  let linkCreated = false
  try {
    symlinkSync(secret, link, 'file')
    linkCreated = true
  } catch {
    linkCreated = false // Windows 未开启开发者模式时无创建符号链接权限，跳过该子项。
  }

  const srv = await startStatic(guardRoot, GUARD_PORT)
  const rawGet = (path) => new Promise((resolveResponse) => {
    const sock = connect(GUARD_PORT, '127.0.0.1', () => {
      sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)
    })
    let data = ''
    sock.on('data', (c) => { data += c })
    sock.on('end', () => {
      const split = data.indexOf('\r\n\r\n')
      resolveResponse({ line: data.split('\r\n')[0], body: split >= 0 ? data.slice(split + 4) : '' })
    })
    sock.on('error', (err) => resolveResponse({ line: `ERR ${err.message}`, body: '' }))
  })

  const index = await rawGet('/')
  const asset = await rawGet('/assets/app.js')
  const route = await rawGet('/supervisor')
  const escapes = []
  for (const path of ['/../outside-secret.json', '/%2e%2e/outside-secret.json', '/assets/../../outside-secret.json', '/..%2foutside-secret.json']) {
    escapes.push(await rawGet(path))
  }
  const badEncoding = await rawGet('/bad%zz')
  const linked = linkCreated ? await rawGet('/linked.json') : null
  await srv.close()
  rmSync(guardRoot, { recursive: true, force: true })

  const denied = (r) => /HTTP\/1\.1 (400|403|404)/.test(r.line) && !r.body.includes(OUTSIDE_SECRET)
  return {
    servesAssets: /HTTP\/1\.1 200/.test(index.line) && index.body.includes('guard')
      && /HTTP\/1\.1 200/.test(asset.line) && asset.body.includes('export const ok')
      && /HTTP\/1\.1 200/.test(route.line),
    blocksEscape: escapes.every(denied) && (!linked || denied(linked)),
    blocksBadEncoding: /HTTP\/1\.1 400/.test(badEncoding.line),
    linkChecked: linkCreated,
  }
}

try {
  // 每个模式只构建并自检一次：两个 real 场景共用同一份测试产物。
  const prepared = new Set()
  for (const scenario of scenarios) {
    if (!prepared.has(scenario.mode)) {
      if (!build(scenario.mode)) {
        // 构建失败必须进入汇总：否则末尾按 failed 计算的退出码会掩盖该失败。
        console.error(`构建失败（${scenario.mode}），终止回归`)
        results.push({ label: `构建（${scenario.mode}）`, ok: false })
        break
      }
      prepared.add(scenario.mode)
      if (scenario.mode === 'real') {
        const text = bundleText('real')
        results.push({ label: '隔离自检：测试配置生效（哨兵 envDir）', ok: text.includes(SENTINEL) })
        results.push({
          label: '隔离自检：real 产物只含显式测试地址与占位令牌',
          ok: text.includes(TEST_AGENT_URL) && text.includes(TEST_PROCUREMENT_URL) && text.includes(TEST_SUPPLIER_URL)
            && text.includes(TEST_AUDIT_URL) && TEST_TOKEN_LIST.every((t) => text.includes(t))
            && text.includes(TEST_AGENT_IDENTITY) && !text.includes(DEFAULT_PROCUREMENT_URL),
        })
        const guard = await staticGuardCheck()
        results.push({ label: '隔离自检：静态服务提供测试资产与 SPA 回退', ok: guard.servesAssets })
        results.push({
          label: `隔离自检：根外 fixture 不被返回${guard.linkChecked ? '（含符号链接）' : '（无符号链接权限，跳过链接子项）'}`,
          ok: guard.blocksEscape,
        })
        results.push({ label: '隔离自检：坏编码请求被拒绝', ok: guard.blocksBadEncoding })
      } else {
        const text = bundleText('mock')
        results.push({
          label: '隔离自检：mock 产物不含测试令牌与替身地址',
          ok: text.includes(SENTINEL) && !TEST_TOKEN_LIST.some((t) => text.includes(t)) && !text.includes(TEST_AGENT_URL),
        })
      }
    }
    console.log(`\n== ${scenario.label} ==`)
    const run = spawnSync(process.execPath, [fileURLToPath(new URL(scenario.file, import.meta.url))], {
      stdio: 'inherit',
      env: { ...process.env, CHAINPERMIT_UI_OUT: dirs[scenario.mode].out },
    })
    results.push({ label: scenario.label, ok: run.status === 0 })
  }
} finally {
  // 正常结束与可处理的失败都会清理本次运行独享的临时目录；
  // 进程被强制终止（如 Ctrl+C、kill -9）时不保证执行到这里。
  rmSync(runRoot, { recursive: true, force: true })
}

results.push({ label: '隔离自检：web/dist 未被测试构建覆盖', ok: distSnapshot() === distBefore })

if (SELF_CHECK === 'build-fail') {
  // 受控坏配置必须让构建失败；若没有，说明开关或配置失效，负向自检本身算失败。
  results.push({ label: '负向自检：受控构建失败被识别', ok: results.some((r) => !r.ok && r.label.startsWith('构建')) })
}

const failed = results.filter((r) => !r.ok)
console.log('\n== 汇总 ==')
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.label}`)
process.exit(failed.length ? 1 : 0)
