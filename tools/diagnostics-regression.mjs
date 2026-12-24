import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import { AndroidApplications, AndroidDiagnostics } from "@reinkit/host"
import { deviceTest } from "./device-test.mjs"

const pkg = "dev.reinkit.companion"
const tag = "ReinKitFixture"
const activity = ".ui.UiFixtureActivity"
const subscription = { types: ["diagnostics.changed"] }
function rejected(code) {
  return (error) => error.detail?.data?.code === code
}
async function until(check) {
  const deadline = Date.now() + 5000
  do {
    if (check()) return
    await sleep(100)
  } while (Date.now() < deadline)
  assert.fail("Diagnostic event timed out")
}

await deviceTest(
  process.argv[2],
  ["control", "app.manage", "diagnostics"],
  async ({ client, binding, acquire, act, invoke, open, request, events }) => {
    const denied = await open([])
    await assert.rejects(
      denied.invoke("diagnostics.process", { package: pkg }),
      rejected("PERMISSION_DENIED"),
    )
    await denied.request("session.close")
    const spectator = await open(["diagnostics"])
    await spectator.request("events.subscribe", subscription)
    const epoch = await acquire()
    const apps = new AndroidApplications(client, binding, epoch)
    const diagnostics = new AndroidDiagnostics(client, binding, epoch)
    await apps.start(pkg, activity)
    await apps.wait(pkg, "foreground", { activity })
    await sleep(500)
    const health = await diagnostics.health(pkg)
    assert(health.running)
    const pid = health.processes.find((row) => row.name === pkg)?.pid
    assert(pid)
    const snapshot = await diagnostics.process(pkg, pid)
    assert(snapshot.processes.some((row) => row.pid === pid && row.uid > 2000))
    assert(snapshot.memory?.pssKiB > 0)
    assert((await diagnostics.frames(pkg, pid)).frames.total > 0)
    assert(Array.isArray((await diagnostics.failures(pkg)).failures))
    await assert.rejects(diagnostics.logs(pkg, { pid: 1 }), rejected("PROCESS_NOT_FOUND"))
    await assert.rejects(invoke("diagnostics.logs", { package: pkg, tag: "*:V" }))
    await assert.rejects(invoke("diagnostics.logs", { package: pkg, includeMessage: true }))
    await assert.rejects(
      spectator.invoke("diagnostics.logs", { package: pkg, tag, includeMessage: true }),
      rejected("CONTROL_LOST"),
    )
    const mark = async () => {
      const receipt = await act({ type: "input.key", version: "1", params: { codes: [20] } })
      assert.equal(receipt.status, "dispatched")
      await sleep(150)
    }
    let metadata
    for (let attempt = 0; attempt < 3; attempt++) {
      await mark()
      metadata = await diagnostics.logs(pkg, { tag, pid, limit: 1 })
      if (metadata.entries.length > 0) break
    }
    assert.equal(metadata.entries.length, 1)
    assert(!("message" in metadata.entries[0]))
    const logs = await diagnostics.logs(pkg, { tag, pid, includeMessage: true })
    assert(
      logs.entries.some(
        (line) => line.pid === pid && line.tag === tag && line.message?.startsWith("Key received "),
      ),
    )
    await request("events.subscribe", subscription)
    const samples = () =>
      events.filter((event) => event.type === "diagnostics.changed").map((event) => event.data)
    await diagnostics.monitor(pkg, {
      tag,
      pid,
      includeMessage: true,
      intervalMs: 500,
      durationMs: 2500,
    })
    await until(() => samples().some((event) => event.kind === "sample"))
    await mark()
    await until(() =>
      samples().some((event) =>
        event.entries?.some((line) => line.message?.startsWith("Key received ")),
      ),
    )
    await until(() =>
      samples().some((event) => event.kind === "ended" && event.reason === "elapsed"),
    )
    await diagnostics.monitor(pkg, { intervalMs: 500 })
    assert.equal((await diagnostics.stop()).active, false)
    assert.equal(spectator.events.filter((event) => event.type === "diagnostics.changed").length, 0)
    await spectator.request("session.close")
    console.log(
      "Scoped process, memory, frames, filtered logs and events verified",
      process.argv[2],
    )
  },
)
