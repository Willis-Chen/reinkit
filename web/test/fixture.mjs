import { once } from "node:events"
import { createServer } from "node:http"

export async function fixture(t) {
  const requests = []
  let stream
  const server = createServer((request, response) => {
    // Accept both request-target forms used by the browser engines.
    if (request.url.startsWith("http://")) {
      const url = new URL(request.url)
      request.url = url.pathname + url.search
    }
    requests.push(request.url)
    if (request.url === "/siblings") {
      response.writeHead(200, { "Content-Type": "text/html" })
      response.end(`<button style="width:200px;height:80px">Show frames</button>
        <script>document.querySelector("button").onclick = () => {
          for (const src of ["/second", "/delayed"]) {
            const frame = document.createElement("iframe")
            frame.src = src
            document.body.append(frame)
          }
        }</script>`)
      return
    }
    if (request.url === "/frame") {
      response.writeHead(200, { "Content-Type": "text/html" })
      response.end('<h1>Delayed frame</h1><iframe src="/delayed"></iframe>')
      return
    }
    if (request.url === "/delayed") {
      setTimeout(() => response.end("Ready"), 350)
      return
    }
    if (request.url === "/events") {
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      response.write("data: In progress\n\n")
      stream = response
      return
    }
    if (request.url.startsWith("/redirect")) {
      response.writeHead(302, { location: decodeURIComponent(request.url.slice(10)) }).end()
      return
    }
    const page = request.url === "/second" ? "B" : "A"
    response.writeHead(200, { "Content-Type": "text/html;charset=UTF-8" })
    response.end(`<!doctype html>
    <main><h1>Order ${page}</h1>
    <input aria-label="Name"><button id="ok">Confirm</button>
    <button id="extra">Other</button>
    <input aria-label="Private" type="password" value="fixture-private">
    <select aria-label="Size"><option value="s">Small</option><option value="l">Large</option></select>
    <a href="/second?omit-query">Next</a>
    <div role="status">Ready</div><div contenteditable="true">fixture-editor</div></main>
    <div style="height:1400px"></div><button>Bottom</button>
    <script>
     window.hits=[]
     document.querySelector("#ok").onclick=()=>{
       hits.push(document.querySelector("h1").innerText)
       document.querySelector("[role=status]").innerText="Submitted "+hits.length
     }
    </script>`)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    finishStream: () => stream.end("data: Complete\n\n"),
  }
}
export function rpc(peer) {
  let id = 0
  const send = (method, params) => peer({ jsonrpc: "2.0", id: ++id, method, params })
  return {
    async init() {
      await send("initialize", { protocolVersion: "2025-06-18" })
      await peer({ jsonrpc: "2.0", method: "notifications/initialized" })
      return (await send("tools/list")).result.tools
    },
    async call(name, args = {}) {
      const { result } = await send("tools/call", { name, arguments: { targetId: "web", ...args } })
      if (result.isError) throw new Error(result.content[0].text)
      return result.structuredContent
    },
  }
}
export const extension = (type, params = {}) => ({ type, version: "1", params })
export const node = (view, name) => view.nodes.find((n) => n.name === name)
export const activate = (view, name) => ({
  type: "activate",
  target: { ref: node(view, name).ref },
})
export const grants = {
  permissions: ["control", "ui.observe", "input.text", "display.snapshot"],
  required: ["ui.observe", "control"],
}
