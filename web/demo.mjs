// Local, synthetic pages in an isolated registry. Exit Monitor to tear down the demo.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { parseArgs } from "node:util"
import { BrowserDevice } from "@reinkit/host"

const {
  values: { viewport },
} = parseArgs({ options: { viewport: { type: "string" } } })

const server = createServer((request, response) => {
  const second = request.url === "/second"
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  })
  response.end(`<!doctype html>
  <html lang="zh"><meta charset="utf-8"><title>ReinKit · Web</title>
  <style>
  *{box-sizing:border-box}
  body{margin:0;background:#f5f6fa;color:#192033;font:24px system-ui;display:grid;place-content:center;height:100vh}
  main{--accent:${second ? "#09725f" : "#5746bd"};width:min(980px,94vw);border-radius:32px;background:white;box-shadow:0 14px 65px #23345910;padding:52px 60px}
  header,section,footer{display:flex;align-items:center;justify-content:space-between;gap:16px}
  header{font:600 22px ui-monospace,monospace;color:var(--accent)}
  time{font-variant-numeric:tabular-nums;color:#656b79}
  h1{font-size:55px;letter-spacing:-1px;margin:54px 0 10px}
  p{margin:0;color:#525b70}
  section{justify-content:start;margin:26px 0 32px}
  input{display:block;width:100%;margin-top:22px;font:inherit;padding:12px 16px;border:2px solid #dcdfed;border-radius:12px;outline-color:var(--accent)}
  button{border:0;background:var(--accent);color:white;border-radius:15px;font:600 26px system-ui;padding:17px 36px;cursor:pointer}
  button+button{background:#f0f2f8;color:#323a50}
  output{margin-left:auto;font-size:35px;font-weight:600;color:var(--accent)}
  footer{font-size:21px;color:#525b70;border-top:1px solid #e1e4eb;padding-top:28px}
  @media(max-width:850px),(max-height:550px){
    body{font-size:18px;height:auto;min-height:100vh}
    main{padding:5vmin}
    header,footer{font-size:15px}
    h1{font-size:clamp(24px,6vw,38px);margin:5vmin 0 10px}
    section{margin:5vmin 0;flex-wrap:wrap}
    button{font-size:18px;padding:12px 16px}
    output{font-size:22px}
  }
  </style><main><header>ReinKit / Web <time></time></header>
  <h1>${second ? "第二个标签页" : "浏览器已共享"}</h1>
  <p id="dimensions"></p>
  <p>如已允许接管，点「接管」后即可操作下方按钮。</p>
  <input aria-label="键盘测试" placeholder="点击这里，用 Mac 键盘输入文字" autocomplete="off">
  <section><button onclick="update(count+1)">点击计数</button><button onclick="update(0)">重置</button><output>0 次</output></section>
  <footer><span>每个标签页独立计数。</span><strong>${second ? "tab2" : "main"}</strong></footer>
  </main><script>
  document.querySelector("#dimensions").textContent=innerWidth+" × "+innerHeight+" CSS px"
  let count=0
  function update(n){count=n;document.querySelector('output').textContent=n+' 次'}
  function tick(){document.querySelector('time').textContent=new Date().toLocaleTimeString('zh-CN',{hour12:false})}
  tick();setInterval(tick,1000)
  </script></html>`)
})
const dir = await mkdtemp("/tmp/reinkit-demo-")
process.env.REINKIT_WEB_DIR = dir
let session
try {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const url = `http://127.0.0.1:${server.address().port}`
  session = await new BrowserDevice("demo", { url, viewport, monitor: "takeover" }).openSession({
    permissions: ["ui.observe", "control", "input.text"],
    required: ["control"],
  })
  const { observationId } = await session.observe({ surfaceId: "main" })
  await session.acquireControl()
  const result = await session.act({
    actionId: "second",
    observationId,
    action: { type: "browser.newTab", version: "1", params: { url: `${url}/second` } },
  })
  await session.releaseControl()
  if (result.status !== "dispatched") throw new Error("Could not open second tab")
  const app = spawn(
    "apps/monitor/macos/build/ReinKit Monitor.app/Contents/MacOS/Monitor",
    ["--web-only"],
    { stdio: "inherit", env: { ...process.env, REINKIT_WEB_DEMO_URL: url } },
  )
  const stop = () => app.kill()
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  console.log(
    "打开「添加设备 → Web」创建浏览器，或点击「Web · Chromium」观看演示。退出窗口即结束演示。",
  )
  const [code, signal] = await once(app, "exit")
  if (code && !signal) process.exitCode = code
} catch (error) {
  if (error.message !== "INVALID_VIEWPORT") throw error
  console.error("请用 --viewport 1920x1080 指定视口，宽高均为 2 到 8192 的整数。")
  process.exitCode = 1
} finally {
  await session?.close()
  server.close()
  server.closeAllConnections()
  await rm(dir, { recursive: true, force: true })
}
