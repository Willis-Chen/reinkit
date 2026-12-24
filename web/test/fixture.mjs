import { once } from "node:events"
import { createServer } from "node:http"

export async function fixture(t) {
  const requests = []
  let stream
  const server = createServer((request, response) => {
    requests.push(request.url)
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
