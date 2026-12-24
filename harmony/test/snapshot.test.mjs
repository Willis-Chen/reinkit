import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:net"
import test from "node:test"
import { captureView, HarmonyDevice, HdcTransport } from "@reinkit/host"

// A synthetic HDC peer keeps the real UITest parser, control channel, action
// ledger and dispatch check in the test without requiring an encoder or phone.
function packet(value) {
  const body = Buffer.from(value)
  const size = Buffer.alloc(4)
  size.writeUInt32BE(body.length)
  return Buffer.concat([size, body])
}

function layout() {
  const node = (type, bounds, extra = {}, children = []) => ({
    attributes: { type, bounds, enabled: "true", hostWindowId: "1", ...extra },
    children,
  })
  return node("Root", "[0,0][100,200]", {}, [
    node("Button", "[0,0][40,50]", { text: "Next", clickable: "true", accessibilityId: "7" }),
    node("Stack", "[60,60][70,80]", { clickable: "true" }, [node("Image", "[60,60][70,80]")]),
  ])
}

async function fixture(t) {
  const f = { tree: layout(), writes: 0 }
  const key = "SNAPSHOT"
  const server = createServer((socket) => {
    const banner = Buffer.alloc(44)
    banner.write("OHOS HDC")
    socket.write(packet(banner))
    let input = Buffer.alloc(0)
    socket.on("data", (data) => {
      input = Buffer.concat([input, data])
      if (input.length < 52 || input.length < 52 + input.readUInt32BE(48)) return
      const command = input.toString("utf8", 52, input.length - 1)
      if (command === "list targets -v") socket.end(packet(`${key} USB Connected demo`))
      else if (command.includes("param get"))
        socket.end(
          packet(
            "DEMO\n26\ntest\narm64-v8a\n__UITEST__\ndumpLayout screenCap click swipe\n__DONE__",
          ),
        )
      else if (command.includes("uitest screenCap")) {
        assert.match(command, /umask 077; trap 'rm -f .*' EXIT;/)
        assert.match(
          command,
          /uitest screenCap -p (\/data\/local\/tmp\/reinkit-[\da-f-]+\.png).*base64 \1$/,
        )
        socket.end(packet(f.png))
      } else if (command.includes("dumpLayout")) socket.end(packet(JSON.stringify(f.tree)))
      else {
        assert.match(command, /^shell uitest uiInput click /)
        f.writes++
        socket.end(packet(command.split("echo ").at(-1)))
      }
    })
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const target = `hdc://127.0.0.1:${server.address().port}/${key}`
  const session = await new HarmonyDevice(new HdcTransport(target)).openSession({
    permissions: ["ui.observe", "display.snapshot", "control"],
    required: ["ui.observe", "input.touch"],
  })
  t.after(async () => {
    await session.close()
    server.close()
  })
  const read = () => session.observe({ surfaceId: "main" })
  const bracket = async (change) => {
    f.tree = layout()
    const before = await read()
    const compare = session.bracketSnapshot(before.observationId)
    change(f.tree.children)
    const after = await read()
    return { before, after, result: compare(after.observationId) }
  }
  const submit = async (view, action) => {
    const actionId = session.nextActionId()
    await session.acquireControl()
    try {
      await session.act({ observationId: view.observationId, actionId, action })
      return await session.wait({ actionId, timeoutMs: 1000 })
    } finally {
      await session.releaseControl()
    }
  }
  return { f, bracket, submit, session }
}

test("UITest stills require no cast extension and do not depend on the video driver", async (t) => {
  const { f, session } = await fixture(t)
  const { PNG } = await import("pngjs")
  f.png = PNG.sync.write(new PNG({ width: 100, height: 200 })).toString("base64")
  const caps = (await session.describe()).capabilities
  assert.equal(caps["display.stream"].state, "unavailable")
  assert.equal(caps["display.snapshot"].state, "ready")
  const shot = await captureView(session, new AbortController().signal)
  assert.equal(shot.image.alignment, "bracketed")
  assert.equal(shot.data.toString("base64"), f.png)
  f.png = "bad"
  await assert.rejects(captureView(session, new AbortController().signal), /SNAPSHOT_UNAVAILABLE/)
})

function resize([, parent]) {
  parent.children[0].attributes.bounds = "[60,62][70,78]"
}
const tap = { type: "tap", target: { x: 10, y: 10 } }

test("partial snapshots exclude the entire parent for references, image points and swipe paths", async (t) => {
  const { f, bracket, submit } = await fixture(t)
  const first = await bracket(resize)
  assert.deepEqual(first.result, {
    ref: first.after.nodes[2].ref,
    excludedBounds: [60, 60, 70, 80],
  })
  assert.equal((await submit(first.before, tap)).code, "STALE_OBSERVATION")
  for (const action of [
    { type: "tap", target: { x: 60, y: 60 } },
    { type: "swipe", start: { x: 5, y: 72 }, end: { x: 90, y: 72 }, durationMs: 200 },
    { type: "activate" },
  ]) {
    const { after, result } = await bracket(resize)
    result.excludedBounds.fill(0)
    if (action.type === "activate") action.target = { ref: after.nodes[1].ref }
    assert.equal((await submit(after, action)).code, "STALE_OBSERVATION")
  }
  assert.equal(f.writes, 0)
  const { after } = await bracket(resize)
  f.tree.children[1].children[0].attributes.bounds = "[61,63][68,77]"
  assert.equal(
    (await submit(after, { type: "activate", target: { ref: after.nodes[0].ref } })).status,
    "dispatched",
  )
  assert.equal(f.writes, 1)
})

test("snapshot identity, semantic and geometry changes invalidate authorization, including at dispatch", async (t) => {
  const { f, bracket, submit } = await fixture(t)
  assert.equal((await bracket(() => {})).result, true)
  for (const change of [
    ([button]) => {
      button.attributes.accessibilityId = "8"
    },
    ([button]) => {
      button.attributes.text = "Other"
    },
    ([button]) => {
      button.attributes.bounds = "[0,0][42,50]"
    },
    ([button]) => {
      button.attributes.focused = "true"
    },
    ([button]) => {
      button.attributes.hostWindowId = "2"
    },
    ([, parent]) => {
      parent.children[0].attributes.clickable = "true"
    },
    ([, parent]) => {
      parent.children[0].attributes.bounds = "[60,64][70,78]"
    },
    ([, parent]) => {
      parent.children[0].attributes.bounds = "[60,58][70,82]"
    },
    ([, parent]) => {
      parent.children = []
    },
  ]) {
    const { after, result } = await bracket((nodes) => {
      resize(nodes)
      change(nodes)
    })
    assert.equal(result, false)
    assert.equal((await submit(after, tap)).code, "STALE_OBSERVATION")
    const partial = await bracket(resize)
    change(f.tree.children)
    assert.equal((await submit(partial.after, tap)).code, "STALE_OBSERVATION")
  }
  assert.equal(f.writes, 0)
})
