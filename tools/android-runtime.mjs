import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import {
  AdbTransport,
  installAndroidCompanion,
  RuntimeClient,
  startAndroidShell,
} from "@reinkit/host"

const [, , command, target] = process.argv
assert(
  ["start", "restart", "recover", "stop", "status", "verify", "companion"].includes(command) &&
    target,
  "Expected start|restart|recover|stop|status|verify|companion SERIAL",
)
const transport = new AdbTransport(target)
const serial = transport.serial
const shell = (cmd) => transport.shell(cmd)
const home = "/data/local/tmp/reinkit"
const app = "dev.reinkit.companion"
const pidOf = (name) => shell(`pidof ${name} || true`)
const runtimePid = () => pidOf("reinkit.shell")
const apk = (name) =>
  new URL(`../android/${name}/build/outputs/apk/debug/${name}-debug.apk`, import.meta.url)

async function until(read, accept, label, timeout = 10000) {
  const deadline = Date.now() + timeout
  do {
    const value = await read()
    if (await accept(value)) return value
    await sleep(160)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${label}`)
}
async function state() {
  const [pid, name, token] = (await shell(`cat ${home}/state`)).split(/\r?\n/)
  assert(
    /^\d+$/.test(pid) &&
      pid === (await runtimePid()) &&
      /^dev\.reinkit\.[a-f0-9-]+$/.test(name) &&
      token,
    "Stale or missing runtime state",
  )
  return { pid, name, token }
}
async function stop() {
  if (!(await runtimePid())) return
  const { pid } = await state()
  await shell(`test "$(pidof reinkit.shell)" = "${pid}" && kill -TERM ${pid}`)
  await until(runtimePid, (p) => !p, "Shell exit")
  await shell(`if [ "$(head -1 ${home}/state 2>/dev/null)" = "${pid}" ]; then rm ${home}/state; fi`)
}
async function spawn(recover = false) {
  await startAndroidShell(transport, { recover })
}
async function withSession(callback, permissions = []) {
  const { pid, name, token } = await state()
  const { port, close } = await transport.forward(`localabstract:${name}`)
  assert(Number.isInteger(port) && port > 0)
  const clients = []
  const connect = async (credential = token) => {
    const { client, negotiated } = await RuntimeClient.connect(
      { port, token: credential, timeoutMs: 4000 },
      { targetId: serial, versions: ["0.1"], mediaFormats: [] },
    )
    clients.push(client)
    assert.equal(name, `dev.reinkit.${negotiated.runtimeId}`)
    return client
  }
  try {
    const runtimeId = name.slice("dev.reinkit.".length)
    const client = await connect()
    const { sessionId, resumeToken } = await client.request("session.open", {
      runtimeId,
      permissions,
      required: [],
    })
    const binding = { runtimeId, sessionId }
    const describe = async () => {
      const desc = await client.request("session.describe", binding)
      const cap = desc.capabilities["android.companion"]
      assert.equal(cap.constraints.shellPid, Number(pid))
      assert.equal(cap.constraints.shellUid, 2000)
      if (cap.state === "ready") {
        assert.equal(cap.constraints.echoedRuntimeId, runtimeId)
        assert(cap.constraints.appUid >= 10000)
      }
      return cap
    }
    return await callback({ client, connect, describe, binding, resumeToken })
  } finally {
    for (const client of clients) client.close()
    await close()
  }
}
const ready = (describe) =>
  until(
    describe,
    (c) => {
      if (
        [
          "version_mismatch",
          "retry_exhausted",
          "app_stopped",
          "bootstrap_unavailable",
          "signer_unavailable",
          "signer_mismatch",
        ].includes(c.reason)
      ) {
        throw new Error(`Companion unavailable (${c.reason})`)
      }
      return c.state === "ready"
    },
    "Binder round trip",
  )
async function status(wait = false) {
  return withSession(async ({ describe, client, binding }) => {
    const cap = wait ? await ready(describe) : await describe()
    console.log(serial, binding.runtimeId, "Shell ready", "Companion", cap)
    await client.request("session.close", binding)
    return binding.runtimeId
  })
}

assert.equal(await shell("id -u"), "2000", "Requires a non-root adb shell")
assert(Number(await shell("getprop ro.build.version.sdk")) >= 26, "Requires API 26+")
assert.equal(await shell("am get-current-user"), "0", "Expected Android user 0")
if (command === "restart" || command === "stop") await stop()
const starting = command === "restart" || command === "start"
if (starting) await startAndroidShell(transport, { shellApk: apk("shell") })
if (command === "recover") await spawn(true)
if (command === "companion")
  await installAndroidCompanion(transport, apk("companion"), { replace: true })
if (command === "verify") await verify()
if (command !== "stop" && (command !== "companion" || (await runtimePid())))
  await status(command === "verify" || command === "companion")

async function verify() {
  assert(transport.source === AdbTransport.localServer && /^emulator-\d+$/.test(serial))
  assert.match(await transport.emulatorName(), /^(?:ReinKit|Reach)_[\d_]+_ARM64$/)
  const reject = (code) => (e) => e.detail?.data?.code === code
  const original = await withSession(
    async ({ describe, binding, client, connect, resumeToken }) => {
      const first = await ready(describe)
      const { appPid, shellPid, generation } = first.constraints
      assert(first.constraints.heartbeatAgeMs >= 0 && first.constraints.heartbeatAgeMs <= 5000)
      console.log("Initial round trip", binding.runtimeId, first.constraints)
      assert.equal(await runtimePid(), String(shellPid))
      assert.equal(await pidOf(app), String(appPid))
      assert.match(
        await shell(
          `CLASSPATH=${home}/shell.apk app_process /system/bin dev.reinkit.shell.Main --serve ${serial}`,
        ),
        /already running/,
      )
      assert.equal(await runtimePid(), String(shellPid))
      await assert.rejects(connect("invalid-credential"), /Connection failed/)
      console.log("Singleton and handshake rejection OK")
      const signal = (sig) =>
        shell(`test "$(pidof ${app})" = "${appPid}" && run-as ${app} kill -${sig} ${appPid}`)
      await signal("STOP")
      try {
        await until(describe, (c) => c.reason === "heartbeat_timeout", "stalled app")
      } finally {
        await signal("CONT")
      }
      const resumed = await ready(describe)
      assert.equal(resumed.constraints.generation, generation)
      await client.request("session.renew", binding)
      console.log("Heartbeat timeout and recovery OK")
      await signal("TERM")
      await until(describe, (c) => c.reason === "app_died", "Binder death")
      const recovered = await ready(describe)
      assert(recovered.constraints.generation > generation)
      assert.notEqual(recovered.constraints.appPid, appPid)
      assert.equal(String(recovered.constraints.appPid), await pidOf(app))
      console.log("App death and recovery on original session", recovered.constraints)
      const next = await connect()
      const params = { ...binding, resumeToken }
      const lease = await next.request("session.resume", params)
      assert(lease.resumeToken !== resumeToken)
      await assert.rejects(client.request("session.renew", binding), reject("SESSION_REPLACED"))
      const replay = await connect()
      await assert.rejects(replay.request("session.resume", params), reject("RESUME_DENIED"))
      await next.request("session.close", binding)
      await assert.rejects(
        replay.request("session.resume", { ...binding, resumeToken: lease.resumeToken }),
        reject("SESSION_EXPIRED"),
      )
      console.log("Resume rotation and stale session rejection OK")
      return binding.runtimeId
    },
  )
  await withSession(
    async ({ client, binding }) => {
      const appPid = await pidOf(app)
      const { controlEpoch } = await client.request("control.acquire", binding)
      await client.request("android.invoke", {
        ...binding,
        controlEpoch,
        operation: "files.push.open",
        params: { path: `aborted-${binding.runtimeId}.bin`, size: 4096, sha256: "0".repeat(64) },
      })
      const abandoned = await shell(`ls ${home}/incoming/transfer-*.part | head -1`)
      assert.match(abandoned, /^\/data\/local\/tmp\/reinkit\/incoming\/transfer--?\d+\.part$/)
      const pid = (await state()).pid
      await shell(`test "$(pidof reinkit.shell)" = "${pid}" && kill -KILL ${pid}`)
      await until(runtimePid, (p) => !p, "unexpected Shell exit")
      await assert.rejects(client.request("session.describe", binding))
      await until(
        () => shell("logcat -d -s ReinKitCompanion:I | tail -5"),
        (s) =>
          s
            .split("\n")
            .some(
              (line) => line.includes("shell died generation=") && line.endsWith(`pid=${appPid}`),
            ),
        "app death notification",
      )
      await spawn(true)
      assert.equal(await shell(`test -e ${abandoned} && echo leaked || echo cleaned`), "cleaned")
    },
    ["control", "files"],
  )
  const second = await status(true)
  assert.notEqual(second, original)
  console.log("Shell death, restart and runtime rotation OK")
  await withSession(async ({ describe, client, binding }) => {
    await shell(`am force-stop --user 0 ${app}`)
    await until(describe, (c) => c.reason === "app_stopped", "explicit force stop")
    await sleep(2200)
    assert.equal(await pidOf(app), "")
    assert.equal((await describe()).reason, "app_stopped")
    await client.request("session.close", binding)
    console.log("Explicit force stop respected")
  })
  await stop()
  await spawn(true)
  await withSession(
    async ({ describe, client, binding }) => {
      await until(describe, (c) => c.reason === "app_stopped", "respect force-stop during recovery")
      assert.equal(await pidOf(app), "")
      const partial = await client.request("android.invoke", {
        ...binding,
        operation: "device.state",
        params: { include: ["displays", "sim"] },
      })
      assert.equal(partial.errors.sim, "COMPANION_UNAVAILABLE")
      assert(partial.displays.some((d) => d.id === "main"))
      await client.request("session.close", binding)
      console.log("Shell recovery respects force-stop and preserves available device state")
    },
    ["device.read"],
  )
  await stop()
  await spawn()
}
