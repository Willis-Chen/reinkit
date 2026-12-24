import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import {
  AdbTransport,
  HdcTransport,
  loadCloudProvider,
  prepareCloudConnection,
} from "@reinkit/host"

const empty = new URL("./does-not-exist/", import.meta.url)
const item = { platform: "android", serial: "DEMO" }
const signal = new AbortController().signal
test("optional provider stays absent without a bundled module", async () => {
  assert.equal(await loadCloudProvider(empty), undefined)
  assert.equal(await loadCloudProvider(new URL("https://example.invalid")), undefined)
})

test("Harmony only accepts the selected key on the supplied remote server", async (t) => {
  const device = { ...item, platform: "harmony" }
  const source = "hdc://[2001:db8::1]:8710"
  const rows = [{ serial: "OTHER", targetId: `${source}/OTHER`, state: "device" }]
  t.mock.method(HdcTransport, "listDevices", async (server, s) => {
    assert.equal(server, source)
    assert.equal(s, signal)
    return rows
  })
  const open = () => prepareCloudConnection(device, "2001:db8::1:8710", empty, signal)
  await assert.rejects(open(), /TARGET_MISMATCH/)
  rows.push({ serial: "DEMO", targetId: `${source}/DEMO`, state: "device" })
  assert.deepEqual(await open(), { target: `${source}/DEMO` })
})

test("cloud bootstrap checks Shell UID, hardware, API and user before touching the device", async (t) => {
  let line = "0\nwrong\n25\n1"
  t.mock.method(AdbTransport.prototype, "shell", async function (cmd) {
    assert.equal(this.source, "adbd://192.0.2.1:5555")
    if (cmd === "getprop ro.serialno") return "reassigned"
    assert.ok(cmd.startsWith("id -u;"))
    return line
  })
  const open = () => prepareCloudConnection(item, "192.0.2.1:5555", empty, signal)
  await assert.rejects(open(), /Non-root/)
  line = "2000\nwrong\n25\n1"
  await assert.rejects(open(), /TARGET_MISMATCH/)
  line = "2000\nDEMO\n25\n1"
  await assert.rejects(open(), /UNSUPPORTED_ANDROID/)
  line = "2000\nDEMO\n26\n1"
  await assert.rejects(open(), /UNSUPPORTED_USER/)
  line = "2000\nDEMO\n26\n0\n123"
  const { android } = await open()
  await assert.rejects(android.openSession({ permissions: [], required: [] }), /TARGET_MISMATCH/)
})

test("cold bootstrap needs only Shell and does not install an app on cold or warm connect", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "rk-apk-"))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const dir = pathToFileURL(`${temp}/`)
  await writeFile(new URL("shell.apk", dir), "stub")
  const installed = []
  let running = false
  const progress = []
  t.mock.method(AdbTransport.prototype, "push", async (path, data) => {
    installed.push([path, data.toString()])
  })
  t.mock.method(AdbTransport.prototype, "shell", async (command) => {
    assert.doesNotMatch(command, /pm install|cmd package install|companion/)
    if (command.startsWith("id -u;")) return `2000\nDEMO\n26\n0${running ? "\n234" : ""}`
    if (command.includes("stat -c")) return "4"
    if (command.includes("app_process")) {
      assert.ok(command.includes("--serve 'DEMO'"))
      running = true
    }
    if (command.includes("echo ready") && running) return "ready"
    return ""
  })
  const stage = (name) => progress.push(name)
  const first = await prepareCloudConnection(item, "192.0.2.1:5555", dir, signal, stage)
  const second = await prepareCloudConnection(item, "192.0.2.2:5555", dir, signal, stage)
  assert.notEqual(first.target, second.target)
  assert.equal(typeof first.prepareCompanion, "function")
  assert.deepEqual(installed, [["/data/local/tmp/reinkit/entry.apk", "stub"]])
  assert.deepEqual(progress, ["upload", "start"])
})

test("UiAutomation recovery requires a single provider-approved helper and a current lease", async (t) => {
  let listing = ""
  const commands = []
  const cancel = new AbortController()
  t.mock.method(AdbTransport.prototype, "shell", async (command) => {
    if (command.startsWith("id -u;")) return "2000\nDEMO\n34\n0\n456"
    commands.push(command)
    return command.includes("kill -TERM") ? "" : listing
  })
  const { recoverAutomation } = await prepareCloudConnection(
    item,
    "192.0.2.1:5555",
    empty,
    cancel.signal,
  )
  const lease = {
    expiresAt: Date.now() + 60000,
    check: async () => {},
    androidAutomationProcesses: ["sample.automation:worker"],
  }
  const run = () => recoverAutomation(lease, "4208e321-5bf4-4f91-9f45-ea444a3ba263")
  for (const row of [
    "",
    "1234 other:worker",
    "11 sample.automation:worker\n22 sample.automation:worker",
    "-1 sample.automation:worker",
    "42 sample.automation:workerX",
  ]) {
    listing = row
    assert.equal(await run(), false)
  }
  listing = "42 sample.automation:worker"
  lease.check = async () => {
    throw Error("LEASE_LOST")
  }
  await assert.rejects(run(), /LEASE_LOST/)
  assert.ok(!commands.some((c) => c.includes("kill -TERM")))
  lease.check = async () => {}
  assert.equal(await run(), false)
  const last = commands.at(-1)
  assert.match(last, /getprop ro.serialno/)
  assert.match(last, /dumpsys accessibility/)
  assert.ok(last.includes("2000 1 sample.automation:worker"))
  assert.match(last, /kill -TERM 42 /)
  lease.check = async () => cancel.abort()
  await assert.rejects(run(), /abort/i)
  assert.equal(commands.filter((c) => c.includes("kill -TERM")).length, 1)
})

test("cold bootstrap reports RUNTIME_APK_MISSING when shell.apk is absent", async (t) => {
  t.mock.method(AdbTransport.prototype, "shell", async (cmd) => {
    assert.ok(cmd.startsWith("id -u;"))
    return "2000\nDEMO\n34\n0\n"
  })
  await assert.rejects(
    prepareCloudConnection(item, "192.0.2.1:5555", empty, signal),
    /RUNTIME_APK_MISSING/,
  )
})
