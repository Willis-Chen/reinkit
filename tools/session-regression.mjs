import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import { AdbTransport, AndroidDevice, AndroidUi } from "@reinkit/host"
import { deviceTest } from "./device-test.mjs"

const serial = process.argv[2]
await deviceTest(serial, [], async ({ shell, request }) => {
  const testActivity = "dev.reinkit.companion/.ui.UiFixtureActivity"
  shell(`am start -W -n ${testActivity}`)
  await sleep(400)
  const session = await new AndroidDevice(new AdbTransport(serial)).openSession({
    permissions: ["ui.observe", "control", "input.text", "clipboard", "diagnostics"],
    required: ["input.touch"],
  })
  const renew = setInterval(() => {
    void request("session.renew").catch(() => clearInterval(renew))
  }, 5000)
  let copied = false
  try {
    const { controlEpoch } = await session.acquireControl()
    const health = await session.invoke("runtime.health")
    assert(health.hasControl && health.companion.state === "ready")
    const ui = new AndroidUi(session.client, session.binding)
    const editor = { description: "ReinKit editor" }
    await ui.wait(editor)
    const send = async (actionId, action, obs, expect) => {
      const observation = obs ?? (await session.observe({ surfaceId: "main" }))
      const receipt = await session.act({
        actionId,
        action,
        observationId: observation.observationId,
        expect,
      })
      const result =
        receipt.status === "accepted" ? await session.wait({ actionId, timeoutMs: 5000 }) : receipt
      assert(["dispatched", "matched"].includes(result.status), JSON.stringify(result))
      assert(result.elapsedMs >= 0)
      return result
    }
    const obs = await session.observe({ surfaceId: "main" })
    const field = obs.nodes.find((n) => n.description === editor.description)
    assert(field)
    const events = session.events(AbortSignal.timeout(5000))
    const actionEvent = (async () => {
      for await (const event of events) if (event.type === "action.changed") return event.data
    })()
    await send("focus", AndroidUi.action(obs, field.ref, "focus"), obs)
    assert.equal((await actionEvent)?.actionId, "focus")
    await ui.wait({ ...editor, focused: true })
    const noOp = await session.act({
      actionId: "already",
      observationId: (await session.observe({ surfaceId: "main" })).observationId,
      action: { type: "input.home", version: "1", params: {} },
      expect: { type: "focused", role: "editable" },
    })
    const skipped =
      noOp.status === "accepted"
        ? await session.wait({ actionId: "already", timeoutMs: 3000 })
        : noOp
    assert.equal(skipped.code, "ALREADY_SATISFIED")
    assert.equal(skipped.injected, false)
    const text = "中文 ✓ ReinKit"
    copied = true
    await send("paste", { type: "input.paste", version: "1", params: { text } })
    await ui.wait({ ...editor, text })
    await session.invoke("clipboard.set", { text: "" })
    copied = false
    console.log("Host session: action event, focus and clipboard paste verified in editor")
    if (process.argv.includes("--renew")) await sleep(16000)
    const next = await session.resume()
    const replay = session.events(AbortSignal.timeout(3000))
    const revoked = await replay.next()
    await replay.return()
    assert.equal(revoked.value?.type, "control.revoked")
    assert.equal(revoked.value.data.controlEpoch, controlEpoch)
    assert.equal(next.controlEpoch, undefined)
    assert.equal(session.controlEpoch, undefined)
    assert.equal((await session.wait({ actionId: "paste", timeoutMs: 0 })).status, "dispatched")
    assert((await session.acquireControl()).controlEpoch > controlEpoch)
    const signal = AbortSignal.abort()
    await assert.rejects(session.wait({ actionId: "paste", timeoutMs: 2000 }, signal), {
      name: "AbortError",
    })
    await session.releaseControl()
    console.log("Resume, receipt retention, explicit control recovery and abort passed")
  } finally {
    clearInterval(renew)
    try {
      if (copied) await session.invoke("clipboard.set", { text: "" })
    } finally {
      await session.close()
      shell("input keyevent KEYCODE_HOME")
    }
  }
})
