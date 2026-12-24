import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:net"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { AdbTransport, RuntimeClient, startReverseTether } from "@reinkit/host"

const [, , serial, mode = "status"] = process.argv
assert(/^emulator-\d+$/.test(serial ?? ""))
assert(["status", "deny", "tether", "wifi"].includes(mode))
const adb = (...args) =>
  execFileSync(
    process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, "platform-tools", "adb") : "adb",
    ["-s", serial, ...args],
    { encoding: "utf8", timeout: 10000 },
  ).trim()
assert.match(adb("emu", "avd", "name").split(/\r?\n/)[0], /^(?:ReinKit|Reach)_[\d_]+_ARM64$/)
assert.equal(adb("shell", "getenforce"), "Enforcing")
const transport = new AdbTransport(serial)
const tunnel = await transport.connectRuntime()
let client, renew
try {
  const connection = await RuntimeClient.connect(
    { ...tunnel, timeoutMs: 12000 },
    { targetId: serial, versions: ["0.1"], mediaFormats: [] },
  )
  client = connection.client
  const { runtimeId } = connection.negotiated
  const { sessionId } = await client.request("session.open", {
    runtimeId,
    permissions: ["network", "control"],
    required: [],
  })
  const binding = { runtimeId, sessionId }
  renew = setInterval(
    () => client.request("session.renew", binding).catch(() => clearInterval(renew)),
    4000,
  )
  await assert.rejects(
    client.request("android.invoke", { ...binding, operation: "network.tether.stop", params: {} }),
  )
  const { controlEpoch } = await client.request("control.acquire", binding)
  const control = { ...binding, controlEpoch }
  const invoke = (operation, params = {}) =>
    client.request("android.invoke", { ...control, operation, params })
  const initial = await invoke("network.status")
  for (const key of ["connected", "internet", "wifi", "vpn", "airplane", "wifiEnabled"])
    assert.equal(typeof initial[key], "boolean", key)
  const { networks } = await invoke("network.wifi.list")
  assert(Array.isArray(networks))
  console.log("Saved networks", networks.length, "connected", initial.connected)
  await assert.rejects(invoke("network.check", { url: "file:///" }))
  await assert.rejects(invoke("network.wifi.connect", { ssid: "bad\nssid" }))
  await assert.rejects(invoke("network.proxy.set", { host: "bad host", port: 8080 }))
  await assert.rejects(invoke("network.tether.start", { socket: "invalid" }))
  assert.equal((await invoke("network.tether.status")).state, "stopped")
  if (mode === "wifi") {
    const ssid = `ReinKit-test-${randomBytes(6).toString("hex")}`
    const saved = async () =>
      (await invoke("network.wifi.list")).networks.filter((n) => n.ssid === ssid)
    assert.equal((await saved()).length, 0)
    try {
      assert((await invoke("network.wifi.add", { ssid, security: "open" })).accepted)
      const created = await saved()
      assert(created.length > 0)
    } finally {
      for (const networkId of new Set((await saved()).map((n) => n.networkId))) {
        assert((await invoke("network.wifi.remove", { networkId })).accepted)
      }
    }
    assert.equal((await saved()).length, 0)
  }
  if (mode === "tether" || mode === "deny") {
    assert.equal(initial.vpn, false)
    const before = adb("reverse", "--list")
    const handle = await startReverseTether(transport, client, control, {
      relayJar: ".cache/network/relay.jar",
    })
    try {
      assert.equal(handle.initial.state, "needsConsent")
      console.log("Complete the VPN consent flow on the dedicated emulator", mode)
      const deadline = Date.now() + 60000
      while (true) {
        const state = await handle.status()
        if (mode === "deny" && state.reason === "denied") break
        if (mode === "tether" && state.state === "running") break
        if (state.state === "stopped" || Date.now() > deadline)
          throw new Error(`Unexpected state ${JSON.stringify(state)}`)
        await sleep(300)
      }
      if (mode === "tether") {
        await sleep(1500)
        assert.equal((await invoke("network.status")).vpn, true)
        // Gnirehtet maps 10.0.2.2 to the host loopback. Reject the TLS handshake deliberately.
        // This proves round-trip transport without requiring DNS, WAN access or custom trust roots.
        let hello = false
        const local = createServer((s) => {
          s.once("data", (bytes) => {
            hello = bytes[0] === 22
            s.end(Buffer.from([21, 3, 3, 0, 2, 2, 40]))
          })
          s.setTimeout(5000, () => s.destroy())
          s.on("error", () => {})
        })
        local.listen(0, "127.0.0.1")
        await once(local, "listening")
        try {
          const result = await invoke("network.check", {
            url: `https://10.0.2.2:${local.address().port}/`,
          })
          const state = await handle.status()
          console.log({ hello, result, state })
          assert(hello && state.sent > 0 && state.received > 0)
          assert.equal(result.reachable, false)
        } finally {
          local.close()
        }
      }
    } finally {
      await handle.close()
    }
    assert.equal(adb("reverse", "--list"), before)
    await sleep(1200)
    assert.equal((await invoke("network.status")).vpn, false)
    assert.equal((await invoke("network.tether.status")).state, "stopped")
  }
  await client.request("session.close", binding)
  console.log("Network verification passed")
} finally {
  clearInterval(renew)
  client?.close()
  await tunnel.close()
}
