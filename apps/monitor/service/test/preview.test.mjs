import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { Preview } from "../dist/preview.js"

const first = {
  type: "select",
  platform: "android",
  id: 1,
  serial: "a",
  quality: "medium",
  codec: "avc1",
}
const second = { ...first, id: 2, serial: "b" }
const listen = { type: "listen", id: 1, target: "10123" }
const configure = { type: "configure", id: 1, codec: "avc1", quality: "low" }

async function until(ready) {
  for (let n = 0; n < 200; n++) {
    if (ready()) return
    await sleep(10)
  }
  assert.fail("Expected event never arrived")
}

const reinKitIme = "dev.reinkit.companion/.ui.ReinKitIme"
function fixture(t, emulator = false) {
  const calls = []
  const messages = []
  const tracks = []
  const state = { geometry: 1, auth: "pending", cleanupFailure: false, rotation: 0, auto: true }
  const open = async (serial, { permissions }) => {
    const video = permissions.includes("display.stream")
    const kind = video
      ? "video"
      : permissions.includes("device.manage")
        ? "rotation"
        : permissions.includes("ime.manage")
          ? "ime"
          : "audio"
    const tag = `${serial}.${kind}`
    calls.push(["open", tag, permissions])
    let requested
    let sequence = 0
    return {
      nextActionId: () => `rk.seq.${++sequence}`,
      binding: {
        runtimeId: (kind === "rotation" || kind === "ime") && state.restarted ? "other" : "r",
      },
      client: {
        async request(method, input) {
          assert.equal(method, "android.invoke")
          if (kind === "ime") {
            const {
              operation,
              params: { id },
              controlEpoch,
            } = input
            const methods = state.methods ?? { installed: [], enabled: [] }
            calls.push([operation, tag, id, controlEpoch])
            if (operation === "ime.enable") methods.enabled.push(id)
            else if (operation === "ime.disable")
              methods.enabled = methods.enabled.filter((key) => key !== id)
            else if (operation === "ime.set") {
              assert(methods.enabled.includes(id))
              methods.selected = id
              state.ime = id === reinKitIme && !state.imePending
              if (id === reinKitIme) await state.onSwitch?.()
            } else assert.equal(operation, "ime.list")
            return structuredClone(methods)
          }
          if (kind === "audio") {
            calls.push([input.operation, tag, input.params])
            assert.equal(input.operation, "app.info")
            return { uid: 1000 }
          }
          assert.equal(kind, "rotation")
          if (input.operation === "device.rotation.set") {
            calls.push(["write", tag, input.controlEpoch, input.params])
            if (state.lostRotation) throw new Error("unconfirmed")
            state.auto = input.params.auto
            if (!state.auto) state.rotation = input.params.rotation
          } else {
            assert.equal(input.operation, "device.rotation")
          }
          return { auto: state.auto, displays: [{ id: "main", rotation: state.rotation }] }
        },
      },
      describe: async () => ({
        capabilities: {
          control: { state: state.control ?? "ready" },
          "ui.observe": { state: state.tree ?? "ready" },
          "android.companion": state.companion,
          "input.touch": {
            state: state.touch ?? "ready",
            constraints: { streamObservation: state.liveTouch },
          },
          "input.text": {
            state: state.text ? "ready" : "unsupported",
            constraints: { editorObservation: state.nativeEditor },
            actions: ["typeText", "input.submit", "input.deleteBackward"],
          },
          "input.ime": { state: state.ime ? "ready" : "unavailable" },
          "keyboard.press": state.editorKeys && {
            state: "ready",
            version: "1",
            actions: ["keyboard.press"],
            constraints: { keys: state.editorKeys },
          },
          "input.key": {
            state: "ready",
            version: "1",
            actions: state.keys ?? [
              "input.back",
              "input.home",
              "input.recents",
              video && serial.startsWith("hdc") ? "input.power" : "input.key",
            ],
          },
        },
        surfaces: [{ surfaceId: "main", geometryVersion: state.geometry }],
      }),
      async acquireControl() {
        await state.acquire?.()
        this.controlEpoch = 1
        calls.push(["acquire", tag])
      },
      async releaseControl() {
        this.controlEpoch = undefined
        calls.push(["release", tag])
      },
      async observe(request) {
        await state.observe?.(request)
        return {
          ...(request.streamId && {
            frame: { streamId: state.stream ?? request.streamId, frameSeq: 1 },
          }),
          editorId: request.include?.includes("editor") ? state.editorId : undefined,
          nodes: state.nodes,
          surfaceId: "main",
          observationId: "view",
          width: 1080,
          height: 1920,
          geometryVersion: state.geometry,
        }
      },
      async act({ action }) {
        calls.push(["act", tag, action])
        await state.act?.()
        return { status: state.inputStatus ?? "dispatched", code: state.inputCode }
      },
      async wait({ actionId }) {
        calls.push(["wait", tag, actionId])
        return { status: "unknown" }
      },
      invoke: async (method, input) => {
        calls.push([method, tag, input])
        if (method === "audio.status") {
          if (state.companion)
            return { "audio.playback": { state: "unavailable", reason: "companion_unavailable" } }
          const status =
            requested && state.auth === "ready"
              ? { state: "ready", constraints: { sourceId: state.grantedSource ?? requested } }
              : { state: "needsConsent", reason: requested ? state.auth : "user_consent" }
          return { "audio.playback": status }
        }
        if (method === "audio.consent") requested = input.sourceId
        return { accepted: true }
      },
      openMedia: async ({ options, sourceId }, reader) => {
        if (!video) assert.deepEqual(reader, { livePlayback: true })
        calls.push(["subscribe", tag, options, sourceId])
        if (options.quality === "ultra") throw new Error("secret: do not forward")
        const end = Promise.withResolvers()
        const track = {
          streamId: String(tracks.length),
          format: video
            ? {
                kind,
                geometryVersion: state.geometry,
                codec: options.codec,
                width: 720,
                height: 1280,
              }
            : { kind, codec: "pcm_s16le", channels: 1, sampleRate: 48000 },
          frames: (async function* () {
            if (!video) yield { data: new Uint8Array(1920) }
            await end.promise
          })(),
          close: async () => {
            calls.push(["unsubscribe", tag])
            end.resolve()
          },
          finish: end.resolve,
        }
        tracks.push(track)
        return track
      },
      close: async () => {
        calls.push(["close", tag])
        if (state.cleanupFailure) throw new Error("transport unavailable")
      },
    }
  }
  const preview = new Preview(
    (serial, options) => {
      assert.doesNotMatch(serial, /^hdcd?:/)
      return open(serial, options)
    },
    async (m) => {
      messages.push(m)
    },
    async (serial) => {
      if (!emulator) return undefined
      return {
        async setEnabled(enabled) {
          calls.push(["mic", serial, enabled])
          if (enabled ? state.enableFailed : state.disableFailed) throw new Error("unknown")
        },
      }
    },
    (serial) =>
      open(serial, { permissions: ["display.stream", "control", "ui.observe", "input.text"] }),
    (serial, options) => {
      assert.match(serial, /^hdcd?:/)
      return open(serial, options)
    },
  )
  t.after(() => preview.close())
  const run = (command) => preview.dispatch(command)
  return { run, state, messages, tracks, calls, close: () => preview.close() }
}

test("switches serialize teardown before opening the new device and ignore stale commands", async (t) => {
  const { run, calls, messages } = fixture(t)
  await Promise.all([run(first), run(second), run(listen), run(configure)])
  assert.deepEqual(calls, [
    ["open", "a.video", ["display.stream", "control", "ui.observe", "input.text"]],
    ["subscribe", "a.video", { quality: "medium", codec: "avc1" }, undefined],
    ["unsubscribe", "a.video"],
    ["close", "a.video"],
    ["open", "b.video", ["display.stream", "control", "ui.observe", "input.text"]],
    ["subscribe", "b.video", { quality: "medium", codec: "avc1" }, undefined],
  ])
  assert.deepEqual(
    messages.map((m) => m.id),
    [1, 2],
  )
})

test("rejected configuration restores the old video without exposing errors or opening audio", async (t) => {
  const { run, messages, calls } = fixture(t)
  await run(first)
  await run({ ...configure, quality: "ultra" })
  assert.equal(messages.at(-1).quality, "medium")
  assert.match(messages.at(-1).message, /已恢复/)
  assert.equal(JSON.stringify(messages).includes("secret"), false)
  assert.equal(calls.filter(([name]) => name === "open").length, 1)
})

test("Harmony preset changes replace only the owned video and restore the last working preset", async (t) => {
  const { run, calls, messages } = fixture(t)
  const serial = "hdc://192.0.2.10:39001/DEMO"
  await run({ ...first, platform: "harmony", serial })
  await run({ ...configure, quality: "high" })
  await run({ ...configure, quality: "ultra" })
  assert.deepEqual(
    calls.filter(([name]) => name === "subscribe").map(([, , options]) => options),
    ["medium", "high", "ultra", "high"].map((quality) => ({ quality, codec: "avc1" })),
  )
  assert.equal(calls.filter(([name]) => name === "open").length, 1)
  assert.equal(calls.filter(([name]) => name === "unsubscribe").length, 2)
  assert.deepEqual(
    messages.map((m) => m.quality),
    ["medium", "high", "high"],
  )
  assert.match(messages.at(-1).message, /已恢复/)
})

test("operator rotation is scoped to the live track and releases temporary management access", async (t) => {
  const { run, calls, messages, state } = fixture(t)
  await run(first)
  const rotate = { type: "rotate", stream: "0", id: first.id, target: "next" }
  await run({ ...rotate, stream: "old" })
  await run({ ...rotate, id: 2 })
  assert.equal(calls.length, 2)
  state.rotation = 3
  await run(rotate)
  assert.deepEqual(calls.slice(2), [
    ["open", "a.rotation", ["device.read", "device.manage", "control"]],
    ["acquire", "a.rotation"],
    ["write", "a.rotation", 1, { auto: false, rotation: 0 }],
    ["release", "a.rotation"],
    ["close", "a.rotation"],
  ])
  await run({ ...rotate, target: "270" })
  assert.equal(state.rotation, 3)
  await run({ ...rotate, target: "auto" })
  assert.equal(state.auto, true)
  assert.equal(messages.at(-1).type, "rotation")
  assert.equal(messages.at(-1).message, undefined)
})

test("a stale or uncertain rotation never replays a write or stops playback", async (t) => {
  const { run, calls, messages, state } = fixture(t)
  await run(first)
  const rotate = { type: "rotate", stream: "0", id: first.id, target: "90" }
  state.restarted = true
  await run(rotate)
  assert.match(messages.at(-1).message, /重启/)
  state.restarted = false
  state.geometry++
  await run(rotate)
  assert.match(messages.at(-1).message, /方向已变化/)
  state.geometry--
  await run({ ...rotate, target: "45" })
  assert.match(messages.at(-1).message, /无效/)
  state.lostRotation = true
  await run(rotate)
  assert.equal(calls.filter(([name]) => name === "write").length, 1)
  assert.match(messages.at(-1).message, /未能确认/)
  assert.deepEqual(calls.slice(-2), [
    ["release", "a.rotation"],
    ["close", "a.rotation"],
  ])
  assert.ok(!calls.some(([name]) => name === "unsubscribe"))
})

test("rotation changes the stream, an unrelated end disconnects even if teardown fails", async (t) => {
  const { run, state, messages, tracks } = fixture(t)
  await run(first)
  state.geometry++
  tracks[0].finish()
  await until(() => messages.length === 2)
  assert.equal(messages[1].type, "format")
  state.cleanupFailure = true
  tracks[1].finish()
  await until(() => messages.at(-1).type === "error")
  state.cleanupFailure = false
  await run(second)
  assert.equal(messages.at(-1).id, 2)
  assert.equal(messages.at(-1).type, "format")
})

for (const [target, expected] of [
  ["  ", "all"],
  ["com.android.settings", "uid:1000"],
  ["110123", "uid:110123"],
]) {
  test(`playback scope for "${target}" is ${expected} from authorization to subscription`, async (t) => {
    const { run, state, messages, calls } = fixture(t)
    state.auth = "ready"
    await run(first)
    await run({ ...listen, target })
    await until(() => messages.at(-1).type === "pcm")
    const pkg = target === "com.android.settings"
    const permissions = calls.find(([op, tag]) => op === "open" && tag === "a.audio")[2]
    assert.deepEqual(
      permissions,
      pkg ? ["control", "audio.playback", "app.manage"] : ["control", "audio.playback"],
    )
    assert.deepEqual(
      calls.filter(([op]) => op.startsWith("app.")),
      pkg ? [["app.info", "a.audio", { package: target }]] : [],
    )
    assert.equal(calls.find(([op]) => op === "audio.consent")[2].sourceId, expected)
    assert.equal(
      messages.find((m) => m.type === "consent").label,
      expected === "all" ? "全部应用" : expected,
    )
    assert.equal(calls.find(([op, tag]) => op === "subscribe" && tag === "a.audio")[3], expected)
  })
}

test("playback never widens a specific UID grant or retries an invalid filter as all", async (t) => {
  const { run, state, messages, calls } = fixture(t)
  state.auth = "ready"
  state.grantedSource = "all"
  await run(first)
  await run(listen)
  await until(() => messages.at(-1).type === "audioError")
  assert.match(messages.at(-1).message, /音源/)
  await run({ ...listen, target: "2147483648" })
  await until(() => messages.filter((m) => m.type === "audioError").length === 2)
  assert.equal(calls.filter(([op]) => op === "audio.consent").length, 1)
  assert(!calls.some(([op, tag]) => op === "subscribe" && tag === "a.audio"))
})

test("cancel during consent releases the pending request before switching and never opens a mic", async (t) => {
  const { run, calls, messages } = fixture(t)
  await run(first)
  await run(listen)
  await until(() => messages.at(-1).type === "consent")
  await run(second)
  assert.deepEqual(
    calls.filter(([, tag]) => tag === "a.audio").map(([name]) => name),
    [
      "open",
      "audio.status",
      "acquire",
      "audio.consent",
      "release",
      "acquire",
      "audio.status",
      "audio.stop",
      "release",
      "close",
    ],
  )
  assert.deepEqual(calls.find(([method]) => method === "audio.consent")[2], {
    capability: "audio.playback",
    sourceId: "uid:10123",
  })
  assert.equal(messages.at(-1).id, 2)
})

test("a denial ends only the audio attempt, without retry or authority leak", async (t) => {
  const { run, state, messages, calls } = fixture(t)
  state.auth = "denied"
  await run(first)
  await run(listen)
  await until(() => messages.at(-1).type === "audioError")
  assert.match(messages.at(-1).message, /拒绝/)
  assert.deepEqual(calls.filter(([name]) => name === "audio.consent").length, 1)
  assert.deepEqual(calls.slice(-3), [
    ["release", "a.audio"],
    ["audio.status", "a.audio", undefined],
    ["close", "a.audio"],
  ])
  assert(!calls.some(([name]) => name === "unsubscribe"))
  await run(configure)
  assert.equal(messages.at(-1).quality, "low")
})

test("revoked playback reports the device reason and never attempts to re-authorize", async (t) => {
  const { run, state, messages, calls, tracks } = fixture(t)
  state.auth = "ready"
  await run(first)
  await run(listen)
  await until(() => messages.at(-1).type === "pcm")
  assert.equal(messages.at(-2).type, "audioReady")
  state.auth = "projection_revoked"
  tracks[1].finish()
  await until(() => messages.at(-1).type === "audioError")
  assert.match(messages.at(-1).message, /撤销/)
  assert.equal(calls.filter(([method]) => method === "audio.consent").length, 1)
  assert(!calls.some(([method, tag]) => method === "unsubscribe" && tag === "a.video"))
})

test("authorized PCM stays on across quality changes and is released on mute", async (t) => {
  const { run, state, messages, calls } = fixture(t)
  state.auth = "ready"
  await run(first)
  await run(listen)
  await until(() => messages.at(-1).type === "pcm")
  assert.deepEqual(calls.find(([name, tag]) => name === "open" && tag === "a.audio")[2], [
    "control",
    "audio.playback",
  ])
  assert.deepEqual(
    calls.filter(([name]) => name === "release"),
    [["release", "a.audio"]],
  )
  await run(configure)
  assert(!calls.some(([name, tag]) => name === "unsubscribe" && tag === "a.audio"))
  await run({ id: 1, type: "mute" })
  assert.deepEqual(calls.at(-1), ["close", "a.audio"])
  assert.equal(messages.at(-1).type, "muted")
  assert(!calls.some(([name]) => name === "audio.stop"))
})

const pointer = (phase, x = 0.5, y = 0.5) => ({ id: 1, type: "pointer", stream: "0", phase, x, y })

test("Android delivers ten queued taps in order, including edges arriving during a receipt", async (t) => {
  const { run, state, calls, messages } = fixture(t)
  const lease = Promise.withResolvers()
  const receipt = Promise.withResolvers()
  const reads = []
  state.acquire = () => lease.promise
  state.observe = (request) => reads.push(request)
  state.act = () => receipt.promise
  await run(first)
  const commands = Array.from({ length: 10 }, (_, i) =>
    ["down", "up"].map((phase) => pointer(phase, i / 10, 0.25)),
  ).flat()
  const waiting = commands.slice(0, 3).map(run)
  await until(() => reads.length === 1)
  lease.resolve()
  await until(() => calls.some(([name]) => name === "act"))
  waiting.push(...commands.slice(3).map(run))
  assert(!messages.some((m) => m.type === "inputDone"))
  receipt.resolve()
  await Promise.all(waiting)
  assert.deepEqual(reads, [{ surfaceId: "main", include: [] }])
  assert.deepEqual(
    calls.slice(2).map(([name]) => name),
    ["acquire", "act", "act", "release"],
  )
  const steps = calls.filter(([name]) => name === "act").flatMap(([, , a]) => a.params.steps)
  assert.deepEqual(
    steps.map(({ phase, x, y }) => [phase, x, y]),
    commands.map(({ phase, x }) => [phase, Math.floor(1080 * x), 480]),
  )
  assert.equal(messages.filter((m) => m.type === "inputDone").length, 10)
})

test("Android drops unconfirmed burst tails without replay or false successes", async (t) => {
  const { run, state, calls, messages } = fixture(t)
  await run(first)
  const pending = Promise.withResolvers()
  state.act = () => pending.promise
  state.inputStatus = "unknown"
  const down = run(pointer("down"))
  await until(() => calls.some(([name]) => name === "act"))
  const rest = ["up", "down", "up"].map((phase) => run(pointer(phase)))
  pending.resolve()
  await Promise.all([down, ...rest])
  assert.deepEqual(
    calls.slice(2).map(([name]) => name),
    ["acquire", "act", "release"],
  )
  assert(!messages.some((m) => m.type === "inputDone"))
  assert.equal(messages.at(-1).type, "inputError")
})

test("Android keeps separate taps across a navigation command or a stale stream", async (t) => {
  const { run, calls, messages } = fixture(t)
  await run(first)
  await Promise.all([
    run(pointer("down")),
    run(pointer("up")),
    run({ id: 1, type: "navigate", stream: "0", key: "back" }),
    run({ ...pointer("down"), stream: "stale" }),
    run({ ...pointer("up"), stream: "stale" }),
    run(pointer("down")),
    run(pointer("up")),
  ])
  assert.deepEqual(
    calls.filter(([name]) => name === "act").map(([, , a]) => a.type),
    ["input.gesture", "input.back", "input.gesture"],
  )
  assert.equal(messages.filter((m) => m.type === "inputDone").length, 3)
  assert.equal(calls.filter(([name]) => name === "release").length, 3)
})

for (const interrupted of [pointer("cancel"), configure, second]) {
  test(`Android discards pending taps on ${interrupted.phase ?? interrupted.type} during acquire`, async (t) => {
    const { run, state, calls, messages } = fixture(t)
    const lease = Promise.withResolvers()
    let waiting = false
    state.acquire = () => {
      waiting = true
      return lease.promise
    }
    await run(first)
    const taps = ["down", "up", "down", "up"].map((phase) => run(pointer(phase)))
    await until(() => waiting)
    const stop = run(interrupted)
    lease.resolve()
    await Promise.all([...taps, stop])
    assert(!calls.some(([method]) => method === "act"))
    assert.equal(calls.filter(([method]) => method === "release").length, 1)
    assert(!messages.some((m) => m.type === "inputDone"))
  })
}

test("Android overlaps lease and display reads, but never dispatches before both succeed", async (t) => {
  const { run, state, calls } = fixture(t)
  const lease = Promise.withResolvers()
  const reads = []
  state.acquire = () => lease.promise
  state.observe = (request) => reads.push(request)
  await run(first)
  const down = run(pointer("down"))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(reads, [{ surfaceId: "main", include: [] }])
  assert(!calls.some(([name]) => name === "act"))
  lease.resolve()
  await down
  await run(pointer("up"))
  assert.equal(reads.length, 1)
  state.observe = () => {
    throw new Error("geometry unavailable")
  }
  await run(pointer("down"))
  await run(pointer("up"))
  assert.deepEqual(
    calls.slice(2).map(([name]) => name),
    ["acquire", "act", "act", "release", "acquire", "release"],
  )
})

test("iOS binds human input to video, isolates power and distinguishes rejected and uncertain writes", async (t) => {
  const { run, state, calls, messages } = fixture(t)
  const reads = []
  state.observe = (request) => reads.push(request)
  state.liveTouch = true
  state.keys = ["input.home", "input.power"]
  await run({ ...first, platform: "ios" })
  assert.equal(reads.length, 0)
  const tap = async () => {
    await run(pointer("down"))
    await run(pointer("up"))
    return messages.at(-1)
  }
  assert.equal((await tap()).type, "inputDone")
  await run({ type: "navigate", id: 1, stream: "0", key: "home" })
  await run({ type: "navigate", id: 1, stream: "0", key: "power" })
  const live = { surfaceId: "main", include: [], streamId: "0" }
  assert.deepEqual(reads, [live, live, { surfaceId: "main", include: [] }])
  state.inputCode = "STALE_OBSERVATION"
  state.inputStatus = "rejected"
  assert.match((await tap()).message, /未发送/)
  state.inputStatus = "unknown"
  assert.match((await tap()).message, /未确认/)
  state.stream = "replaced"
  assert.match((await tap()).message, /未发送/)
  assert.equal(calls.filter(([k]) => k === "act").length, 5)
  assert.equal(calls.filter(([k]) => k === "release").length, 5)
})

test("Android Shell touch and navigation work without a UI tree or Companion", async (t) => {
  const { run, calls, messages, state } = fixture(t)
  state.tree = "unavailable"
  state.text = true
  const observations = []
  state.observe = async (request) => observations.push(request)
  await run(first)
  const format = messages.find((m) => m.type === "format")
  assert.equal(format.touch, true)
  assert.equal(format.text, true)
  assert.ok(format.keys.includes("home"))
  await run(pointer("down"))
  await run(pointer("up"))
  await run({ type: "navigate", key: "home", stream: "0", id: 1 })
  assert.equal(calls.filter(([name]) => name === "act").length, 3)
  assert.equal(calls.filter(([name]) => name === "release").length, 2)
  assert.deepEqual(observations, Array(2).fill({ surfaceId: "main", include: [] }))
  assert.equal(messages.at(-1).type, "inputDone")
})

for (const missing of ["control", "touch"]) {
  test(`Android still requires ${missing} when the UI tree is ready`, async (t) => {
    const { run, state, calls, messages } = fixture(t)
    state[missing] = "unavailable"
    await run(first)
    assert.equal(messages.find((m) => m.type === "format").touch, false)
    await run(pointer("down"))
    assert.ok(!calls.some(([name]) => name === "acquire"))
  })
}

test("live drag maps image fractions to display pixels, bounds queued moves and releases once", async (t) => {
  const { run, calls, messages } = fixture(t)
  await run(first)
  await run(pointer("down", 0, 0))
  const moves = Array.from({ length: 100 }, (_, i) => run(pointer("move", i / 100, 0.5)))
  await Promise.all([...moves, run(pointer("up", 1, 1))])
  const actions = calls
    .filter(([name]) => name === "act")
    .map(([, , action]) => action.params.steps[0])
  assert.deepEqual(actions, [
    { phase: "down", x: 0, y: 0 },
    { phase: "move", x: 1069, y: 960 },
    { phase: "up", x: 1079, y: 1919 },
  ])
  assert.equal(calls.filter(([name]) => name === "acquire").length, 1)
  assert.equal(calls.filter(([name]) => name === "release").length, 1)
  assert.equal(messages.at(-1).type, "inputDone")
})

test("an old geometry or stream cannot control the new picture, cancellation releases a drag", async (t) => {
  const { run, state, calls, messages } = fixture(t)
  await run(first)
  state.geometry = 2
  await run(pointer("down"))
  assert.equal(messages.at(-1).type, "inputError")
  assert.equal(calls.at(-1)[0], "release")
  await run(configure)
  await run(pointer("down"))
  assert(!calls.some(([name]) => name === "act"))
  await run({ ...pointer("down"), stream: "1" })
  await run({ ...pointer("cancel"), stream: "1" })
  await run({ ...pointer("up"), stream: "1" })
  assert.equal(calls.filter(([name]) => name === "act").length, 1)
  assert.equal(calls.at(-1)[0], "release")
})

test("switch releases the old gesture before subscribing, and ignores its delayed up", async (t) => {
  const { run, calls } = fixture(t)
  await run(first)
  await run(pointer("down"))
  await run(second)
  await run(pointer("up"))
  assert.deepEqual(
    calls.slice(-5).map(([name, tag]) => [name, tag]),
    [
      ["release", "a.video"],
      ["unsubscribe", "a.video"],
      ["close", "a.video"],
      ["open", "b.video"],
      ["subscribe", "b.video"],
    ],
  )
})

test("uncertain writes are never replayed and do not stop the video", async (t) => {
  const { run, state, calls, messages } = fixture(t)
  await run(first)
  state.inputStatus = "accepted"
  await run(pointer("down"))
  await run(pointer("move"))
  await run(pointer("up"))
  assert.deepEqual(
    calls.slice(2).map(([name]) => name),
    ["acquire", "act", "wait", "release"],
  )
  assert.equal(messages.at(-1).type, "inputError")
  state.inputStatus = "dispatched"
  await run({ ...pointer("wheel"), dx: 1, dy: -2 })
  assert.deepEqual(calls.at(-2)[2].params, { x: 540, y: 960, dx: 1, dy: -2 })
  assert.equal(messages.at(-1).type, "inputDone")
})

const mic = (enabled, id = 1) => ({ type: "hostMic", enabled, id })

test("local emulator microphone is opt-in and independent of playback and quality", async (t) => {
  const { run, state, messages, calls } = fixture(t, true)
  await run(first)
  assert.equal(messages.at(-1).type, "hostMicAvailable")
  assert(!calls.some(([op]) => op === "mic"))
  state.auth = "ready"
  await run(listen)
  await until(() => messages.at(-1).type === "pcm")
  await run(mic(true))
  await run(mic(true))
  assert.equal(messages.at(-1).enabled, true)
  await run(configure)
  await run({ id: 1, type: "mute" })
  assert.deepEqual(
    calls.filter(([op]) => op === "mic"),
    [["mic", "a", true]],
  )
  assert(!JSON.stringify(calls).includes("audio.microphone"))
  await run(mic(false))
  assert.equal(messages.at(-1).enabled, false)
  await run({ type: "stop", id: 1 })
  assert.deepEqual(
    calls.filter(([op]) => op === "mic"),
    [
      ["mic", "a", true],
      ["mic", "a", false],
    ],
  )
})

test("switch, stop and exit turn off only the microphone opened on that device", async (t) => {
  const { run, calls, close } = fixture(t, true)
  await run(first)
  await run(mic(true))
  await run(second)
  await run(mic(true))
  assert.deepEqual(calls.slice(2, 5), [
    ["mic", "a", true],
    ["mic", "a", false],
    ["unsubscribe", "a.video"],
  ])
  await run(mic(true, 2))
  await run({ type: "stop", id: 2 })
  await run({ ...first, id: 3 })
  await run(mic(true, 3))
  await close()
  assert.deepEqual(
    calls.filter(([op]) => op === "mic"),
    [
      ["mic", "a", true],
      ["mic", "a", false],
      ["mic", "b", true],
      ["mic", "b", false],
      ["mic", "a", true],
      ["mic", "a", false],
    ],
  )
})

test("unsupported devices never substitute Android recording or speaker output", async (t) => {
  const { run, messages, calls } = fixture(t)
  await run(first)
  await run(mic(true))
  assert.equal(messages.at(-1).enabled, false)
  assert.match(messages.at(-1).message, /不支持/)
  assert.equal(calls.length, 2)
})

test("unconfirmed microphone enable is rolled back, failed shutdown warns across device switches", async (t) => {
  const { run, messages, calls, state } = fixture(t, true)
  await run(first)
  state.enableFailed = true
  await run(mic(true))
  assert.deepEqual(calls.slice(-2), [
    ["mic", "a", true],
    ["mic", "a", false],
  ])
  assert.equal(messages.at(-1).enabled, false)
  assert.match(messages.at(-1).message, /未能开启/)
  state.enableFailed = false
  await run(mic(true))
  state.disableFailed = true
  await run(mic(false))
  assert.equal(messages.at(-1).enabled, true)
  assert.match(messages.at(-1).message, /无法确认/)
  await run(second)
  assert(messages.some((m) => m.type === "hostMicWarning" && / a /.test(m.message)))
  assert.equal(messages.at(-1).id, 2)
  assert(calls.some(([op, tag]) => op === "close" && tag === "a.video"))
})
test("Harmony Connect never invokes Android audio, rotation or unknown keys", async (t) => {
  const { calls, run, messages } = fixture(t, true)
  const serial = "hdcd://192.0.2.10:39999"
  await run({ ...first, platform: "harmony", serial })
  assert.equal(messages.at(-1).touch, true)
  assert.equal(messages.length, 1)
  await run(listen)
  await run({ type: "rotate", id: 1, target: "next", stream: "0" })
  await run({ type: "navigate", key: "unknown", id: 1, stream: "0" })
  assert.deepEqual(
    calls.map(([name]) => name),
    ["open", "subscribe"],
  )
  assert.equal(messages.length, 1)
})

test("Harmony viewer sends a single device action at release and none on cancellation", async (t) => {
  const { calls, run } = fixture(t)
  await run({ ...first, platform: "harmony", serial: "hdc://127.0.0.1:8710/DEMO" })
  await run(pointer("down"))
  await run(pointer("cancel"))
  await run(pointer("up"))
  assert.ok(!calls.some(([kind]) => kind === "act"))
  await run(pointer("down"))
  await run(pointer("up"))
  await run(pointer("down", 0.2, 0.25))
  await run(pointer("move", 0.5, 0.4))
  await run(pointer("up", 0.8, 0.75))
  const actions = calls.filter(([kind]) => kind === "act").map(([, , action]) => action)
  assert.deepEqual(actions[0], { type: "tap", target: { x: 540, y: 960 } })
  assert.equal(actions.length, 2)
  assert.equal(actions[1].type, "swipe")
  assert.deepEqual(actions[1].start, { x: 216, y: 480 })
  assert.deepEqual(actions[1].end, { x: 864, y: 1440 })
  assert.ok((Math.hypot(864 - 216, 1440 - 480) * 1000) / actions[1].durationMs <= 40000)
  assert.equal(calls.filter(([kind]) => kind === "release").length, 3)
})

test("Harmony treats small pointer drift as a tap and converts a wheel event into one swipe", async (t) => {
  const { calls, run } = fixture(t)
  await run({ ...first, platform: "harmony", serial: "hdc://127.0.0.1:8710/DEMO" })
  await run(pointer("down"))
  await run(pointer("up", 0.505, 0.5))
  await run({ ...pointer("wheel"), dy: -1 })
  const actions = calls.filter(([name]) => name === "act").map(([, , action]) => action)
  assert.equal(actions[0].type, "tap")
  assert.equal(actions[1].type, "swipe")
  assert.equal(actions[1].end.y, actions[1].start.y - 192)
  assert.equal(actions.length, 2)
})
test("Harmony silently drops expired or uncertain touches, without hiding a confirmed fault", async (t) => {
  const { run, state, calls, messages } = fixture(t)
  await run({ ...first, platform: "harmony", serial: "hdc://127.0.0.1:8710/DEMO" })
  for (const [status, code] of [
    ["rejected", "STALE_OBSERVATION"],
    ["unknown", undefined],
    ["accepted", undefined],
  ]) {
    state.inputStatus = status
    state.inputCode = code
    await run(pointer("down"))
    await run(pointer("up"))
  }
  assert.equal(calls.filter(([kind]) => kind === "act").length, 3)
  assert.equal(calls.filter(([kind]) => kind === "release").length, 3)
  assert.ok(!messages.some((m) => m.type === "inputError" || m.type === "inputDone"))
  state.inputStatus = "unknown"
  state.inputCode = "UITEST_INPUT_FAILED"
  await run(pointer("down"))
  await run(pointer("up"))
  assert.equal(messages.at(-1).type, "inputError")
  assert.match(messages.at(-1).message, /拒绝/)
})

test("iOS tree refresh is read-only, isolated from Android and scoped to the current selection", async (t) => {
  const messages = []
  const calls = []
  const end = Promise.withResolvers()
  const unexpected = async () => {
    calls.push("Android")
    throw new Error("Unexpected Android session")
  }
  const preview = new Preview(
    unexpected,
    async (event) => messages.push(event),
    unexpected,
    async (serial) => {
      calls.push(serial)
      return {
        describe: async () => ({ capabilities: { control: { state: "unsupported" } } }),
        async observe() {
          calls.push("tree")
          if (calls.length > 3) throw new Error("private request data")
          return {
            geometryVersion: 1,
            surfaceId: "main",
            width: 360,
            height: 800,
            observationId: "o",
            nodes: [
              {
                depth: 0,
                role: "Application",
                name: "Example",
                ref: "root",
                bounds: [0, 0, 360, 800],
                visible: true,
                sensitive: false,
              },
            ],
          }
        },
        async openMedia() {
          return {
            streamId: "stream",
            format: { kind: "video", codec: "avc1", width: 720, height: 1600, geometryVersion: 1 },
            frames: {
              [Symbol.asyncIterator]() {
                return { next: () => end.promise }
              },
            },
            async close() {
              end.resolve({ done: true })
            },
          }
        },
        async close() {
          calls.push("closed")
        },
      }
    },
  )
  t.after(() => preview.close())
  await preview.dispatch({ ...first, platform: "ios", serial: "ios:explicit" })
  await preview.dispatch(listen)
  await preview.dispatch({ id: 1, type: "tree", stream: "stream" })
  await preview.dispatch({ id: 1, type: "rotate", stream: "stream", target: "next" })
  await preview.dispatch({ id: 1, type: "snapshot", stream: "old" })
  await preview.dispatch({ id: 1, type: "press", stream: "stream", observationId: "o", ref: "n" })
  assert.deepEqual(calls, ["ios:explicit", "tree"])
  assert.equal(messages.at(-1).type, "tree")
  assert.equal(messages.at(-1).nodes[0].role, "Application")
  await preview.dispatch({
    type: "pointer",
    stream: "stream",
    id: 1,
    phase: "down",
    x: 0.5,
    y: 0.5,
  })
  await preview.dispatch({ id: 1, type: "snapshot", stream: "stream", treeRequest: "first" })
  assert.equal(messages.at(-1).treeRequest, "first")
  assert.deepEqual(messages.at(-1).nodes, messages.find((m) => m.type === "tree").nodes)
  await preview.dispatch({ id: 1, type: "snapshot", stream: "stream", treeRequest: "next" })
  assert.equal(messages.at(-1).treeRequest, "next")
  assert.match(messages.at(-1).message, /读取失败/)
  await preview.dispatch({ id: 1, type: "stop" })
  await preview.dispatch({ id: 1, type: "snapshot", stream: "stream" })
  assert.deepEqual(calls, ["ios:explicit", "tree", "tree", "tree", "closed"])
})

test("the iOS preview identifies startup failures without displaying arbitrary diagnostics", async (t) => {
  const messages = []
  const unexpected = async () => assert.fail("Unexpected Android request")
  let reason
  const preview = new Preview(
    unexpected,
    async (event) => messages.push(event),
    unexpected,
    async () => {
      throw new Error(`iOS Simulator startup failed: ${reason}`)
    },
  )
  t.after(() => preview.close())
  for (const [stage, label] of [
    ["prepare", /SDK/],
    ["runner", /XCTest Runner/],
    ["publish", /用户目录/],
    ["timeout", /超时/],
    ["private diagnostic", /无法投屏/],
  ]) {
    reason = stage
    await preview.dispatch({ ...first, platform: "ios", serial: "ios:explicit" })
    assert.equal(messages.at(-1).type, "error")
    assert.match(messages.at(-1).message, label)
    assert.doesNotMatch(messages.at(-1).message, /private diagnostic/)
  }
})

test("navigation requires the current stream and geometry and never retries uncertain writes", async (t) => {
  for (const platform of ["android", "harmony"]) {
    const { run, calls, state, messages } = fixture(t)
    await run({
      ...first,
      platform,
      serial: platform === "android" ? "a" : "hdc://127.0.0.1:8710/one",
    })
    const go = (key, stream = "0") => run({ type: "navigate", key, stream, id: 1 })
    await go("home", "stale")
    for (const key of ["back", "home", "recents", "power"]) await go(key)
    assert.deepEqual(
      calls.filter(([k]) => k === "act").map((c) => c[2].type),
      [
        "input.back",
        "input.home",
        "input.recents",
        platform === "android" ? "input.key" : "input.power",
      ],
    )
    state.inputStatus = "unknown"
    await go("back")
    assert.equal(messages.at(-1).type, "inputError")
    state.geometry++
    await go("home")
    assert.equal(messages.at(-1).type, "inputError")
    assert.equal(calls.filter(([k]) => k === "act").length, 5)
    assert.equal(calls.filter(([k]) => k === "release").length, 6)
  }
})

test("wrong stream installation is ignored, package errors do not interrupt video or echo paths", async (t) => {
  const { run, calls, messages } = fixture(t)
  await run(first)
  const op = { type: "install", id: 1, stream: "old", path: "/private/not-a-package" }
  await run(op)
  assert.equal(calls.length, 2)
  await run({ ...op, stream: "0" })
  assert.equal(messages.at(-1).type, "installation")
  assert(messages.at(-1).message)
  assert(!JSON.stringify(messages).includes("private"))
  assert(!calls.some(([k]) => k === "unsubscribe"))
})

test("disconnect cancels an installation still queued for the old stream", async (t) => {
  const { run, calls, messages } = fixture(t)
  await run(first)
  const queued = run({ type: "install", id: 1, stream: "0", path: "/private/app.apk" })
  await run({ type: "stop", id: 1 })
  await queued
  assert.equal(calls.filter(([k]) => k === "open").length, 1)
  assert(!messages.some((m) => m.type === "installation"))
})

test("a partial navigation capability never enables or dispatches unsupported actions", async (t) => {
  const { run, calls, state, messages } = fixture(t)
  state.keys = ["input.home"]
  await run(first)
  assert.deepEqual(messages.at(-1).keys, ["home"])
  await run({ id: 1, type: "navigate", stream: "0", key: "recents" })
  assert(!calls.some(([k]) => k === "acquire"))
})

const editor = { focused: true, editable: true, enabled: true, visible: true, sensitive: false }
const typing = { type: "keyboard", stream: "0", id: 1 }
test("Android keyboard uses geometry only, without nodes or a reported editor", async (t) => {
  const { run, calls, messages, state } = androidEditor(t)
  state.nativeEditor = true
  state.tree = "unavailable"
  state.editorKeys = ["Backspace", "Enter"]
  state.nodes = undefined
  state.observe = async (request) => assert.deepEqual(request.include, [])
  await run(first)
  assert.equal(messages.at(-1).text, true)
  for (const input of [{ text: "a" }, { key: "Backspace" }, { text: "中" }, { key: "Enter" }]) {
    await run({ ...typing, ...input })
    assert.equal(messages.at(-1).type, "inputDone")
  }
  assert.deepEqual(
    calls.filter((c) => c[0] === "act").map((c) => c[2].type),
    ["input.keys", "keyboard.press", "ime.edit", "keyboard.press"],
  )
})

test("Android keyboard sends keys and IME text regardless of reported field type", async (t) => {
  const { run, calls, state, messages } = androidEditor(t)
  state.nodes = [{ ...editor, sensitive: true }]
  state.observe = async (request) => assert.deepEqual(request.include, [])
  await run(first)
  for (const input of [{ text: "a" }, { text: "中" }, { key: "Backspace" }]) {
    await run({ ...typing, ...input })
    assert.equal(messages.at(-1).type, "inputDone")
  }
  assert.equal(calls.filter(([op]) => op === "act").length, 3)
})

test("keyboard checks permission, stream and geometry", async (t) => {
  const { run, calls, messages, state } = fixture(t)
  await run(first)
  assert.equal(messages.at(-1).text, false)
  const input = { ...typing, text: "example" }
  await run(input)
  assert.equal(messages.at(-1).type, "inputError")
  state.text = true
  await run({ ...input, stream: "old" })
  state.geometry++
  await run(input)
  assert.equal(calls.filter((c) => c[0] === "act").length, 0)
  assert(!JSON.stringify(messages).includes("example"))
})
test("Monitor uses Runtime editor keys and respects the advertised subset", async (t) => {
  const { run, calls, messages, state } = fixture(t)
  state.text = true
  state.nodes = [editor]
  state.editorKeys = ["Backspace"]
  await run(first)
  await run({ ...typing, key: "Backspace" })
  assert.equal(messages.at(-1).type, "inputDone")
  await run({ ...typing, key: "Enter" })
  assert.equal(messages.at(-1).type, "inputError")
  assert.deepEqual(
    calls.filter(([kind]) => kind === "act").map((call) => call[2]),
    [{ type: "keyboard.press", version: "1", params: { key: "Backspace" } }],
  )
})
test("Android keyboard inserts without whole-field fallback, preserves editing order and never retries unknown writes", async (t) => {
  const { run, calls, messages, state } = fixture(t)
  state.nodes = [editor]
  state.text = true
  await run(first)
  assert.equal(messages.at(-1).text, true)
  await Promise.all([
    run({ ...typing, text: "a" }),
    run({ ...typing, text: "b" }),
    run({ ...typing, key: "Backspace" }),
  ])
  await run({ ...typing, text: "中" })
  assert.match(messages.at(-1).message, /输入法/)
  state.ime = true
  await run({ ...typing, text: "中" })
  state.inputStatus = "accepted"
  await run({ ...typing, key: "Enter" })
  assert.equal(messages.at(-1).type, "inputError")
  assert.deepEqual(
    calls.filter((c) => c[0] === "act").map((c) => c[2]),
    [
      { type: "input.keys", version: "1", params: { text: "ab" } },
      { type: "input.key", version: "1", params: { code: 67, phase: "press" } },
      { type: "ime.edit", version: "1", params: { edit: "replace", text: "中" } },
      { type: "input.key", version: "1", params: { code: 66, phase: "press" } },
    ],
  )
  assert.equal(calls.at(-1)[0], "release")
  assert.equal(calls.filter((c) => c[0] === "wait").length, 1)
})
function androidEditor(t) {
  const wall = fixture(t)
  wall.state.text = true
  wall.state.nodes = [{ ...editor, package: "sample", windowId: 1, id: "field" }]
  wall.state.methods = {
    installed: ["original", reinKitIme, "other"],
    enabled: ["original", "other"],
    selected: "original",
  }
  return wall
}

test("Android enables the IME once on Unicode input and leaves it selected on stop", async (t) => {
  const { run, state, calls, messages } = androidEditor(t)
  await run(first)
  await run({ ...typing, text: "A" })
  assert(!calls.some((c) => c[1] === "a.ime"))
  await run({ ...typing, text: "中" })
  assert.equal(state.methods.selected, reinKitIme)
  await run({ ...typing, text: "文" })
  assert.equal(messages.filter((m) => m.type === "imeSwitch").length, 1)
  assert.deepEqual(
    calls
      .filter((c) => c[0] === "act")
      .slice(1)
      .map((c) => c[2]),
    ["中", "文"].map((text) => ({
      type: "ime.edit",
      version: "1",
      params: { edit: "replace", text },
    })),
  )
  assert(!calls[0][2].includes("ime.manage"))
  assert.equal(calls.filter((c) => c[0] === "open" && c[1] === "a.ime").length, 1)
  assert(
    calls.findIndex((c) => c[0] === "close" && c[1] === "a.ime") <
      calls.findLastIndex((c) => c[0] === "acquire" && c[1] === "a.video"),
  )
  await run({ type: "stop", id: 1 })
  assert.equal(state.methods.selected, reinKitIme)
  assert(state.methods.enabled.includes(reinKitIme))
  assert.deepEqual(
    calls.filter((c) => c[0].startsWith("ime.") && c[0] !== "ime.list"),
    [
      ["ime.enable", "a.ime", reinKitIme, 1],
      ["ime.set", "a.ime", reinKitIme, 1],
    ],
  )
  assert.equal(calls.filter((c) => c[0] === "release" && c[1] === "a.ime").length, 1)
})

test("Unicode requires permission and the same runtime to switch IME", async (t) => {
  const { run, state, calls } = androidEditor(t)
  const unicode = { ...typing, text: "中" }
  await run(first)
  state.text = false
  await run(unicode)
  state.text = true
  assert(!calls.some((c) => c[1] === "a.ime"))
  state.nodes = [editor]
  state.restarted = true
  await run(unicode)
  assert(!calls.some((c) => c[0] === "act" || c[0].startsWith("ime.")))
})

test("Android keeps the operator's replacement IME and existing enablement", async (t) => {
  const { run, state, calls, close } = androidEditor(t)
  state.methods.enabled.push(reinKitIme)
  await run(first)
  await run({ ...typing, text: "中" })
  state.methods.selected = "other"
  state.ime = false
  await run({ ...typing, text: "文" })
  await close()
  assert.equal(state.methods.selected, "other")
  assert(state.methods.enabled.includes(reinKitIme))
  assert.equal(calls.filter((c) => c[0] === "ime.set").length, 1)
  assert.equal(calls.filter((c) => c[0] === "act").length, 1)
})

for (const mode of ["blur", "changed geometry", "unconfirmed switch", "missing input connection"]) {
  test(`Android preserves device IME after ${mode} without sending text`, async (t) => {
    const { run, state, calls, messages } = androidEditor(t)
    state.imePending = mode === "missing input connection"
    state.onSwitch = async () => {
      if (mode === "blur") await run({ ...typing, type: "keyboardBlur" })
      if (mode === "changed geometry") state.geometry++
      if (mode === "unconfirmed switch") throw new Error("uncertain")
    }
    await run(first)
    await run({ ...typing, text: "中文" })
    assert(calls.some((c) => c[0] === "ime.set"))
    assert(!calls.some((c) => c[0] === "act"))
    assert.equal(state.methods.selected, reinKitIme)
    assert(state.methods.enabled.includes(reinKitIme))
    if (mode !== "blur") assert.equal(messages.at(-1).type, "inputError")
    assert(!JSON.stringify(messages).includes("中文"))
  })
}

test("Android leaves a preselected IME alone and never retries uncertain commits", async (t) => {
  const { run, state, calls, close, messages } = androidEditor(t)
  state.ime = true
  state.inputStatus = "accepted"
  await run(first)
  await run({ ...typing, text: "中文" })
  assert.equal(messages.at(-1).type, "inputError")
  assert.match(messages.at(-1).message, /重复输入/)
  await close()
  assert(!calls.some((c) => c[1] === "a.ime"))
  assert.equal(calls.filter((c) => c[0] === "act").length, 1)
})

test("closing a preview never reopens an IME administration session", async (t) => {
  const { run, state, close, calls } = androidEditor(t)
  await run(first)
  await run({ ...typing, text: "中文" })
  state.restarted = true
  await close()
  assert.equal(calls.filter((c) => c[0] === "open" && c[1] === "a.ime").length, 1)
  assert(calls.some((c) => c[0] === "close" && c[1] === "a.video"))
})

test("focus loss during observation discards queued keyboard writes and releases control", async (t) => {
  const { run, calls, state } = fixture(t)
  const gate = Promise.withResolvers(),
    entered = Promise.withResolvers()
  state.nodes = [editor]
  state.text = true
  state.observe = () => {
    entered.resolve()
    return gate.promise
  }
  await run(first)
  const one = run({ ...typing, text: "x" })
  await entered.promise
  const two = run({ ...typing, key: "Enter" })
  await run({ ...typing, type: "keyboardBlur" })
  gate.resolve()
  await Promise.all([one, two])
  assert(!calls.some((c) => c[0] === "act"))
  assert.equal(calls.at(-1)[0], "release")
})
test("iOS sends text, Return and single backward deletion, Harmony checks acceptsText", async (t) => {
  const { run, calls, state, messages } = fixture(t)
  state.text = true
  state.nodes = [editor]
  await run({ ...first, platform: "ios" })
  await run({ ...typing, text: "ab" })
  await run({ ...typing, key: "Backspace" })
  await run({ ...typing, key: "Enter" })
  await run({ ...typing, key: "Delete" })
  assert.equal(messages.at(-1).type, "inputError")
  await run({ ...second, platform: "harmony", serial: "hdc://127.0.0.1:8710/DEMO" })
  const input = { ...typing, id: 2, stream: "1", text: "test" }
  await run(input)
  assert.equal(messages.at(-1).type, "inputError")
  state.nodes = [{ ...editor, sensitive: true, acceptsText: true }]
  await run(input)
  assert.equal(messages.at(-1).type, "inputDone")
  assert.deepEqual(
    calls.filter((c) => c[0] === "act").map((c) => c[2].type),
    ["typeText", "input.deleteBackward", "input.submit", "typeText"],
  )
})

test("audio shows why the bridge is offline and does not request consent", async (t) => {
  const { state, run, calls, messages } = fixture(t)
  state.companion = { state: "unavailable", reason: "retry_exhausted" }
  await run(first)
  await run(listen)
  await until(() => messages.some((m) => m.type === "audioError"))
  assert.match(messages.find((m) => m.type === "audioError").message, /重启 Runtime/)
  assert.ok(!calls.some((c) => c[0] === "audio.consent"))
})
