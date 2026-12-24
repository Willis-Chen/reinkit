import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { RuntimeClient } from "@reinkit/host"

export async function deviceTest(serial, permissions, run) {
  assert(/^emulator-\d+$/.test(serial))
  const bin = process.env.ANDROID_HOME
    ? join(process.env.ANDROID_HOME, "platform-tools", "adb")
    : "adb"
  const adb = (...args) =>
    execFileSync(bin, ["-s", serial, ...args], { encoding: "utf8", timeout: 20000 }).trim()
  const shell = (cmd) => adb("shell", cmd)
  assert.match(adb("emu", "avd", "name").split(/\r?\n/)[0], /^(?:ReinKit|Reach)_[\d_]+_ARM64$/)
  assert.equal(shell("id -u"), "2000")
  const [pid, name, token] = adb("exec-out", "cat", "/data/local/tmp/reinkit/state").split(/\r?\n/)
  assert.equal(pid, shell("pidof reinkit.shell"))
  const port = Number(adb("forward", "tcp:0", `localabstract:${name}`))
  const clients = []
  const hello = {
    targetId: serial,
    versions: ["0.1"],
    mediaFormats: ["video/avc", "video/hevc", "audio/raw", "audio/opus", "audio/mp4a-latm"],
  }
  async function open(permissions) {
    const events = []
    const {
      client,
      negotiated: { runtimeId },
    } = await RuntimeClient.connect({ port, token, onEvent: (e) => events.push(e) }, hello)
    clients.push(client)
    const desc = await client.request("session.open", { runtimeId, permissions, required: [] })
    const binding = { runtimeId, sessionId: desc.sessionId }
    const request = (method, args = {}) => client.request(method, { ...binding, ...args })
    let controlEpoch
    const acquire = async () => {
      controlEpoch = (await request("control.acquire")).controlEpoch
      return controlEpoch
    }
    const invoke = (operation, params = {}) =>
      request("android.invoke", { operation, params, controlEpoch })
    const observe = (include = []) => request("observe", { surfaceId: "main", include })
    const act = async (action, observationId, actionId = randomUUID()) => {
      const result = await request("act", {
        action,
        observationId: observationId ?? (await observe()).observationId,
        actionId,
        controlEpoch,
      })
      return result.status === "accepted" ? request("wait", { actionId, timeoutMs: 5000 }) : result
    }
    return {
      client,
      desc,
      binding,
      request,
      invoke,
      observe,
      act,
      acquire,
      open,
      events,
      adb,
      shell,
    }
  }
  try {
    const session = await open(permissions)
    await run(session)
    await session.request("session.close")
  } finally {
    for (const client of clients) client.close()
    adb("forward", "--remove", `tcp:${port}`)
  }
}
