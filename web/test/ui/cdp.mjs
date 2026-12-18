// 浏览器回归：Edge headless + CDP 驱动。不属于产品代码，仅用于前端验收复跑。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

/** Edge 路径：可用 EDGE_PATH 覆盖；否则取 Windows 常见安装位置。 */
export function resolveEdge() {
  const candidates = [
    process.env.EDGE_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
  ].filter(Boolean)
  const found = candidates.find((p) => existsSync(p))
  if (!found) throw new Error('未找到 Edge/Chrome，请用 EDGE_PATH 指定可执行文件路径')
  return found
}

export class CDP {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    this.listeners = new Map()
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id) {
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
      } else {
        for (const h of this.listeners.get(msg.method) || []) h(msg.params)
      }
    })
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  on(method, handler) {
    const list = this.listeners.get(method) || []
    list.push(handler)
    this.listeners.set(method, list)
  }
  close() { try { this.ws.close() } catch {} }
}

export async function waitFor(fn, { timeout = 10000, interval = 100, label = '' } = {}) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeout) {
    try {
      last = await fn()
      if (last) return last
    } catch (err) { last = err }
    await new Promise((r) => setTimeout(r, interval))
  }
  throw new Error(`等待超时：${label || '条件未满足'}（最后结果：${last instanceof Error ? last.message : JSON.stringify(last)}）`)
}

export async function launchEdge({ port, userDataDir, edgePath }) {
  const proc = spawn(edgePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking',
    `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`,
    '--window-size=1440,1000', 'about:blank',
  ], { stdio: 'ignore' })
  const target = await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (!res.ok) return null
      const targets = await res.json()
      return targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || null
    } catch { return null }
  }, { timeout: 25000, label: 'Edge DevTools 端口' })
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true })
  })
  return { proc, cdp: new CDP(ws), kill: () => { try { ws.close() } catch {}; try { proc.kill() } catch {} } }
}

/** 页面内求值封装：异常直接抛出，便于定位。 */
export function makeEval(cdp) {
  return async function ev(expression) {
    const r = await cdp.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    })
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    }
    return r.result.value
  }
}

/** 通过 CDP 给 file input 设置本地文件：会触发页面 change 事件，用于验证真实文件读取路径。 */
export async function setFileInput(cdp, selector, filePath) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1 })
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector })
  if (!nodeId) throw new Error(`未找到文件输入框：${selector}`)
  await cdp.send('DOM.setFileInputFiles', { nodeId, files: [filePath] })
}

export function makeReport() {
  const items = []
  return {
    items,
    check(name, ok, detail = '') {
      items.push({ name, ok: !!ok, detail })
      console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ` | ${detail}` : ''}`)
      return !!ok
    },
    summary(label) {
      const failed = items.filter((i) => !i.ok)
      console.log(`\n${label}: ${items.length - failed.length}/${items.length} 通过`)
      if (failed.length) console.log('失败项：\n' + failed.map((f) => `- ${f.name} ${f.detail}`).join('\n'))
      return failed.length === 0
    },
  }
}
