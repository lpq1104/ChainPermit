// 复用 8 号的浏览器测试工具。仅在回环地址启动临时服务，不读写 web/.env 和 web/dist。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchEdge, makeEval, resolveEdge, setFileInput, waitFor } from "../../../web/test/ui/cdp.mjs";
import { startStatic, WEB_ROOT } from "../../../web/test/ui/servers.mjs";
import { createAuditServer } from "../src/server.ts";

const loopback = "127.0.0.1";

async function listen(server) {
  server.listen(0, loopback);
  await once(server, "listening");
  return server.address().port;
}

function buildWeb(dir, out, base, token) {
  const env = {
    CHAINPERMIT_UI_OUT: out, CHAINPERMIT_UI_ENVDIR: join(dir, "env"),
    VITE_USE_MOCK: "false", VITE_AUDIT_BASE_URL: base, VITE_AUDITOR_TOKEN: token,
  };
  for (const name of ["PATH", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE", "LOCALAPPDATA"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const vite = spawnSync(process.execPath, [
    "node_modules/vite/bin/vite.js", "build", "--config", "test/ui/vite.test.config.mjs",
  ], { cwd: WEB_ROOT, env, windowsHide: true, timeout: 90000 });
  assert.equal(vite.status, 0, "前端测试构建失败，请核对 web 依赖");
}

export async function withAuditPage(mode, check) {
  const edgePath = resolveEdge();
  const dir = await mkdtemp(join(tmpdir(), "cp-audit-web-"));
  const token = randomBytes(32).toString("hex");
  let site, api, edge;
  try {
    const out = join(dir, "dist");
    site = await startStatic(out, 0);
    const origin = "http://" + loopback + ":" + site.server.address().port;
    api = createAuditServer({
      ...process.env, SERVICE_MODE: mode, MOCK_SCENARIO: "normal",
      AUDITOR_TOKEN: token, MOCK_SUPERVISOR_TOKEN: "", CORS_ALLOWED_ORIGINS: origin,
    });
    const base = "http://" + loopback + ":" + await listen(api);
    const calls = [];
    api.prependListener("request", (req, res) => {
      if (req.headers.origin !== origin) return;
      res.once("finish", () => calls.push({
        path: req.url, method: req.method, status: res.statusCode,
        cors: res.getHeader("Access-Control-Allow-Origin") === origin,
        auth: req.headers.authorization === "Bearer " + token,
      }));
    });
    const get = async path => {
      const r = await fetch(base + path, {
        headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(30000),
      });
      assert.equal(r.status, 200, "审计服务 HTTP " + r.status);
      const reply = await r.json();
      assert.equal(reply.meta.mode, mode);
      assert.equal(reply.ok, true);
      return reply.data;
    };
    await get("/health");
    buildWeb(dir, out, base, token);
    const probe = createServer();
    const port = await listen(probe);
    await new Promise(resolve => probe.close(resolve));
    edge = await launchEdge({ port, userDataDir: join(dir, "edge"), edgePath });
    const { cdp } = edge;
    const errors = [];
    cdp.on("Runtime.exceptionThrown", () => errors.push("JS exception"));
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.navigate", { url: origin + "/audit" });
    const ui = pageControls(cdp, calls);
    await ui.until(() => ui.visible("审计工作台"), "挂载审计工作台");
    await ui.until(() => ui.visible("real（直连服务）"), "页面必须直连审计 HTTP");
    const result = await check({ ...ui, get, dir, mode, calls });
    assert.deepEqual(errors, []);
    assert.ok(calls.some(c => c.method === "OPTIONS" && c.status === 204), "未收到跨域预检");
    assert.ok(calls.every(c => c.cors && (c.method === "OPTIONS" || c.path === "/health" ? !c.auth : c.auth)));
    assert.ok(!(await ui.visible(token)), "页面不应显示会话");
    return result;
  } finally {
    if (edge) {
      // Windows 上启动程序可能把窗口交给另一个进程，仅终止启动程序会留下目录锁。
      await Promise.race([edge.cdp.send("Browser.close").catch(() => {}), delay(2000, undefined, { ref: false })]);
      await edge.kill();
    }
    if (site) await site.close();
    if (api?.listening) await new Promise(resolve => {
      api.close(resolve);
      api.closeAllConnections();
    });
    for (let attempt = 0; ; attempt++) {
      try {
        await rm(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt >= 12 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(error.code)) throw error;
        await delay(250);
      }
    }
  }
}

function pageControls(cdp, calls) {
  const ev = makeEval(cdp);
  const until = (fn, label) => waitFor(fn, { timeout: 30000, label });
  const visible = text => ev("document.body.innerText.includes(" + JSON.stringify(text) + ")");
  const field = name => 'document.querySelector(\'[name="' + name + '"]\')';
  const input = (name, value) => ev(`(() => {
    const element = ${field(name)};
    element.value = ${JSON.stringify(value)};
    element.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const omit = checked => ev(`(() => {
    const element = ${field("auditOmitContent")};
    if (element.checked !== ${checked}) element.click();
  })()`);
  const button = label => `[...document.querySelectorAll("button")].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
  const click = async label => {
    await until(() => ev(`${button(label)}?.disabled === false`), "按钮 " + label);
    await ev(button(label) + ".click()");
  };
  const submit = async (action, path, status = 200) => {
    const index = calls.length;
    if (typeof action === "string") await click(action);
    else await action();
    const response = await until(() => calls.slice(index).find(c => c.path === path && c.method !== "OPTIONS"), path);
    assert.equal(response.status, status, path);
    assert.equal(response.method, path.endsWith("/verify-evidence") ? "POST" : "GET");
    await ev("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
  };
  async function select(file) {
    await setFileInput(cdp, 'input[name="auditEvidenceFile"]', file);
    await until(() => ev(button("核验文件") + "?.disabled === false"), "文件读取");
  }
  async function capture(path) {
    const { data } = await cdp.send("Page.captureScreenshot", {
      format: "png", captureBeyondViewport: true, fromSurface: true,
    });
    await writeFile(path, Buffer.from(data, "base64"), { flag: "wx" });
  }
  return { ev, visible, until, input, omit, click, submit, select, capture, reload: () => cdp.send("Page.reload") };
}
