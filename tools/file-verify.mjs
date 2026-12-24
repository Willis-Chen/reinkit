import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AdbTransport,
  pullDirectory,
  pullFile,
  pushDirectory,
  pushFile,
  pushUrl,
  RuntimeClient,
} from "@reinkit/host"

const serial = process.argv[2]
assert(/^emulator-\d+$/.test(serial ?? ""))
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
const sandbox = await mkdtemp(join(tmpdir(), "reinkit-files-"))
const folder = `verify-${randomUUID()}`
const debugName = `${folder}.bin`
const picture = `${folder}.png`
const pkg = "dev.reinkit.companion"
const bytes = randomBytes(1024 * 1024 + 203)
const sha256 = createHash("sha256").update(bytes).digest("hex")
const size = bytes.length
const events = []
let client, renew, invoke, unbind, server
try {
  const connection = await RuntimeClient.connect(
    {
      ...tunnel,
      timeoutMs: 15000,
      onEvent: (e) => {
        if (e.type === "transfer.changed") events.push(e.data)
      },
    },
    { targetId: serial, versions: ["0.1"], mediaFormats: [] },
  )
  client = connection.client
  const { runtimeId } = connection.negotiated
  const { sessionId } = await client.request("session.open", {
    runtimeId,
    permissions: ["control", "files"],
    required: ["files"],
  })
  const binding = { runtimeId, sessionId }
  renew = setInterval(
    () => client.request("session.renew", binding).catch(() => clearInterval(renew)),
    4000,
  )
  await client.request("events.subscribe", { ...binding, types: ["transfer.changed"] })
  await assert.rejects(
    client.request("android.invoke", {
      ...binding,
      operation: "files.mkdir",
      params: { path: folder },
    }),
  )
  const { controlEpoch } = await client.request("control.acquire", binding)
  invoke = (operation, params) =>
    client.request("android.invoke", { ...binding, controlEpoch, operation, params })
  for (const path of ["../state", "/data/local/tmp/reinkit/state", "a//b", "a/../../x"])
    await assert.rejects(invoke("files.stat", { path }))
  await invoke("files.mkdir", { path: folder })
  const path = `${folder}/data.bin`
  const partial = await invoke("files.push.open", { path, size, sha256 })
  const transferId = partial.transferId
  const data = bytes.subarray(0, 50000).toString("base64")
  await assert.rejects(invoke("files.push.chunk", { transferId, offset: 42, data }))
  await invoke("files.push.chunk", { transferId, offset: 0, data })
  await assert.rejects(invoke("files.push.commit", { transferId }))
  const progress = []
  await pushFile(invoke, path, bytes, {
    resumeId: transferId,
    onProgress: (s) => progress.push(s.offset),
  })
  assert.equal(progress[0], 50000)
  assert.equal(progress.at(-1), size)
  assert(events.some((e) => e.transferId === transferId && e.state === "committed"))
  const verified = await invoke("files.hash", { path })
  assert.equal(verified.sha256, sha256)
  assert.equal(verified.md5, createHash("md5").update(bytes).digest("hex"))
  assert.equal((await invoke("files.stat", { path })).size, size)
  assert((await pullFile(invoke, path)).equals(bytes))
  const aborted = new AbortController()
  const cancelled = `${folder}/cancel.bin`
  await assert.rejects(
    pushFile(invoke, cancelled, bytes, {
      signal: aborted.signal,
      onProgress: (s) => {
        if (s.offset) aborted.abort()
      },
    }),
  )
  assert.equal((await invoke("files.exists", { path: cancelled })).exists, false)
  const wrong = await invoke("files.push.open", {
    path: cancelled,
    size: 0,
    sha256: "0".repeat(64),
  })
  await assert.rejects(invoke("files.push.commit", { transferId: wrong.transferId }))
  assert.equal((await invoke("files.exists", { path: cancelled })).exists, false)
  console.log(serial, "binary chunks, resume, transfer events, cancel and integrity passed")

  const source = join(sandbox, "in"),
    result = join(sandbox, "out")
  await mkdir(join(source, "目录"), { recursive: true })
  await writeFile(join(source, "目录", "bytes.bin"), bytes)
  await writeFile(join(source, "empty"), "")
  await pushDirectory(invoke, `${folder}/source`, source)
  await invoke("files.copy", { path: `${folder}/source`, to: `${folder}/copied`, recursive: true })
  await invoke("files.move", { path: `${folder}/copied`, to: `${folder}/moved`, recursive: true })
  await pullDirectory(invoke, `${folder}/moved`, result)
  assert((await readFile(join(result, "目录", "bytes.bin"))).equals(bytes))
  assert.equal((await readFile(join(result, "empty"))).length, 0)
  console.log(serial, "recursive copy, move and download passed")

  server = createServer((_req, res) => {
    res.setHeader("Content-Length", size)
    res.end(bytes)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port
  unbind = await transport.reverse(`tcp:${port}`, `tcp:${port}`)
  await assert.rejects(pushUrl(invoke, `${folder}/bad.bin`, "file:///invalid", { size, sha256 }))
  await pushUrl(invoke, `${folder}/url.bin`, `http://127.0.0.1:${port}/data`, { size, sha256 })
  assert((await pullFile(invoke, `${folder}/url.bin`)).equals(bytes))
  console.log(serial, "device URL via local reverse passed")

  const debug = { name: debugName, package: pkg, path, allowDebugApp: true }
  await assert.rejects(invoke("files.debug.push", { ...debug, allowDebugApp: false }))
  await assert.rejects(invoke("files.debug.push", { ...debug, package: "android" }))
  await invoke("files.debug.push", debug)
  assert.equal(
    (await invoke("files.debug.pull", { ...debug, path: `${folder}/debug.bin` })).sha256,
    sha256,
  )
  console.log(serial, "run-as debug round trip passed")

  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    "base64",
  )
  await pushFile(invoke, `${folder}/pixel.png`, pixel)
  await invoke("files.import", { path: `${folder}/pixel.png`, name: picture })
  const scan = await invoke("files.scan", { name: picture })
  assert.equal(scan.scan, "indexed")
  assert.match(scan.uri, /^content:\/\/media\/external\/file\/\d+$/)
  console.log(serial, "album import and media scan", scan.scan)
  await invoke("files.delete", { path: folder, recursive: true })
  assert.equal((await invoke("files.exists", { path: folder })).exists, false)
  await client.request("session.close", binding)
  invoke = undefined
} finally {
  clearInterval(renew)
  server?.close()
  if (unbind) await unbind()
  if (invoke) await invoke("files.delete", { path: folder, recursive: true }).catch(() => {})
  client?.close()
  await tunnel.close()
  await rm(sandbox, { recursive: true, force: true })
  // Fixture teardown only. All operation tests above go through authenticated Runtime calls.
  adb("shell", "run-as", pkg, "rm", "-f", `files/reinkit/${debugName}`)
  adb("shell", "rm", "-f", `/storage/emulated/0/Pictures/ReinKit/${picture}`)
}
