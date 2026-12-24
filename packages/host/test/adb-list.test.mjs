import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import {
  AdbDiscovery,
  AdbTransport,
  bindAgentTargets,
  installAndroidCompanion,
  startLocalAdbServer,
} from "@reinkit/host"

async function listen(t, accept) {
  const sockets = new Set()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on("error", () => socket.destroy())
    socket.on("close", () => sockets.delete(socket))
    accept(socket)
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  return server.address().port
}
const frame = (s) => Buffer.byteLength(s).toString(16).padStart(4, "0") + s
async function server(t, receive) {
  const port = await listen(t, (socket) => {
    let buffer = ""
    socket.on("data", (chunk) => {
      buffer += chunk.toString()
      while (buffer.length >= 4) {
        const size = Number.parseInt(buffer.slice(0, 4), 16)
        assert(Number.isFinite(size))
        if (buffer.length < 4 + size) return
        const request = buffer.slice(4, 4 + size)
        buffer = buffer.slice(4 + size)
        receive(socket, request)
      }
    })
  })
  return `adb://127.0.0.1:${port}`
}

test("Companion streams once, skips installed packages and cancels a pending installer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "rk-optional-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const apk = pathToFileURL(join(dir, "stub.apk"))
  const bytes = Buffer.from([0, 1, 0, 3])
  await writeFile(apk, bytes)
  let installed = false
  const uploads = []
  const prompt = Promise.withResolvers()
  const source = await server(t, (socket, request) => {
    if (request === "host:transport:demo") return socket.write("OKAY")
    if (request.startsWith("shell:")) {
      socket.end(`OKAY2000\nDEMO\n34\n0\n${installed ? "package:/installed.apk" : ""}\n`)
      return
    }
    assert.equal(request, "exec:cmd package install -S 4")
    socket.removeAllListeners("data")
    socket.write("OKAY")
    let data = Buffer.alloc(0)
    socket.on("data", (chunk) => {
      data = Buffer.concat([data, chunk])
      if (data.length < bytes.length) return
      assert.deepEqual(data, bytes)
      uploads.push(data)
      if (uploads.length === 1) socket.end("Failure [INSTALL_FAILED_USER_RESTRICTED]\n")
      else prompt.resolve()
    })
  })
  const adb = new AdbTransport(`${source}/demo`)
  await assert.rejects(
    installAndroidCompanion(adb, apk, { hardwareSerial: "OTHER" }),
    /TARGET_MISMATCH/,
  )
  installed = true
  assert.equal(await installAndroidCompanion(adb, apk), "present")
  assert.equal(uploads.length, 0)
  installed = false
  await assert.rejects(installAndroidCompanion(adb, apk), /^Error: COMPANION_INSTALL_FAILED$/)
  const controller = new AbortController()
  const pending = installAndroidCompanion(adb, apk, { signal: controller.signal })
  await prompt.promise
  controller.abort()
  await assert.rejects(pending, /COMPANION_CANCELLED/)
  assert.equal(uploads.length, 2)
})

test("only a refused local ADB probe permits one explicit start, followed by a healthy probe", async (t) => {
  const sdk = await mkdtemp(join(tmpdir(), "reinkit-adb-"))
  const env = { ...process.env }
  t.after(async () => {
    process.env = env
    await rm(sdk, { recursive: true, force: true })
  })
  process.env = {
    ...env,
    ANDROID_HOME: sdk,
    ANDROID_ADB_SERVER_PORT: "9999",
    ADB_SERVER_SOCKET: "tcp:other:9999",
  }
  const tools = join(sdk, "platform-tools")
  await mkdir(tools)
  await writeFile(
    join(tools, "adb"),
    `#!/bin/sh
test -z "$ANDROID_ADB_SERVER_PORT$ADB_SERVER_SOCKET" || exit 1
echo "$*" >> "$ANDROID_HOME/calls"
`,
    { mode: 0o700 },
  )
  let probes = 0
  const list = t.mock.method(AdbTransport, "listDevices", async () => {
    if (++probes === 1) throw Object.assign(new Error("closed"), { code: "ECONNREFUSED" })
    return []
  })
  await Promise.all([startLocalAdbServer(), startLocalAdbServer()])
  assert.equal(probes, 2)
  await startLocalAdbServer()
  list.mock.mockImplementation(async () => {
    throw new Error("invalid protocol")
  })
  await assert.rejects(startLocalAdbServer(), /invalid protocol/)
  assert.equal(await readFile(join(sdk, "calls"), "utf8"), "-P 5037 start-server\n")
})

test("default server and explicit routing reject ambiguous targets", async () => {
  assert.equal(AdbTransport.localServer, "adb://127.0.0.1:5037")
  assert.equal(new AdbTransport("127.0.0.1:5555").source, AdbTransport.localServer)
  assert.equal(new AdbTransport("adbd://[::1]:5555").serial, "[::1]:5555")
  for (const invalid of [
    "",
    "a b",
    "adbd://h:0",
    "adbd://h:65536",
    "adb://h:1",
    "adb://h:1/a/b",
    "adbd://h:1/other",
    "adb://u:p@h:1/serial",
  ]) {
    assert.throws(() => new AdbTransport(invalid), TypeError)
  }
})

test("server snapshots distinguish states and consume fragmented/coalesced frames", async (t) => {
  const listing =
    "emulator-5554  device product:demo model:Pixel_8 transport_id:1\r\nusb:1\tunauthorized\n10.0.0.2:5555 offline\ninvalid! device\nusb recovery\n"
  const source = await server(t, (socket, request) => {
    assert(["host:devices-l", "host:track-devices-l"].includes(request))
    socket.write("OK")
    setTimeout(
      () => socket.write(`AY${frame(listing)}${request.startsWith("host:track") ? "0000" : ""}`),
      8,
    )
  })
  const initial = await AdbTransport.listDevices(source)
  assert.deepEqual(initial, [
    {
      platform: "android",
      serial: "emulator-5554",
      state: "device",
      model: "Pixel_8",
      targetId: `${source}/emulator-5554`,
    },
    { platform: "android", serial: "usb:1", state: "unauthorized", targetId: `${source}/usb:1` },
    {
      platform: "android",
      serial: "10.0.0.2:5555",
      state: "offline",
      targetId: `${source}/10.0.0.2:5555`,
    },
  ])
  const watch = AdbTransport.watchDevices(source)
  assert.deepEqual((await watch.next()).value, initial)
  assert.deepEqual((await watch.next()).value, [])
  await watch.return()
})

test("a failed, truncated or malformed server reply is not a successful empty list", async (t) => {
  for (const response of ["FAIL0004nope", "OKAY0003ab", "OKAYbad!", "oops"]) {
    const source = await server(t, (s) => s.end(response))
    await assert.rejects(AdbTransport.listDevices(source), /ADB/)
  }
})

test("independent sources preserve duplicate serials, isolate loss and release subscriptions", async (t) => {
  const requests = []
  const make = (uid) =>
    server(t, (socket, request) => {
      requests.push([uid, request])
      if (request === "host:devices-l" || request === "host:track-devices-l")
        socket.write(`OKAY${frame("same device\n")}`)
      else if (request === "host:transport:same") socket.write("OKAY")
      else if (request === "shell:id -u") socket.end(`OKAY${uid}\n`)
      else assert.fail(request)
    })
  const a = await make("2000")
  const b = await make("2001")
  const bad = await server(t, (s) => s.end("FAIL0004nope"))
  const snapshots = new Map()
  const discovery = new AdbDiscovery((s) => snapshots.set(s.source, s), a)
  t.after(() => discovery.close())
  discovery.setSources([a, b, b, bad])
  await t.waitFor(() => assert.equal(snapshots.size, 3))
  assert.equal(snapshots.get(bad).failed, true)
  assert.equal(requests.length, 2)
  const ids = [a, b].map((source) => snapshots.get(source).devices[0].targetId)
  assert.deepEqual(ids, [`${a}/same`, `${b}/same`])
  assert.deepEqual(await Promise.all(ids.map((id) => new AdbTransport(id).shell("id -u"))), [
    "2000",
    "2001",
  ])
  assert.deepEqual([...(await bindAgentTargets(ids)).keys()], ids)
  await assert.rejects(bindAgentTargets([`${a}/other`]), /unavailable/)
  discovery.setSources([])
  assert.deepEqual(snapshots.get(b).devices, [])
  assert.equal(snapshots.get(a).devices.length, 1)
})

test("remote transport routes runtime checks, localabstract streams and cleanup to that source", async (t) => {
  const commands = []
  const source = await server(t, (socket, request) => {
    commands.push(request)
    if (request === "host:transport:same") socket.write("OKAY")
    else if (request === "shell:id -u") socket.end("OKAY2000\n")
    else if (request === "shell:cat /data/local/tmp/reinkit/state")
      socket.end("OKAY42\ndev.reinkit.abcd\ntest-token\n")
    else if (request === "shell:pidof reinkit.shell") socket.end("OKAY42\n")
    else if (request === "localabstract:dev.reinkit.abcd") {
      socket.removeAllListeners("data")
      socket.write("OKAYhello")
      socket.pipe(socket)
    } else if (request.startsWith("reverse:")) socket.end("OKAYOKAY")
    else assert.fail(request)
  })
  const transport = new AdbTransport(`${source}/same`)
  const link = await transport.connectRuntime()
  t.after(() => link.close())
  assert.equal(link.targetId, "same")
  const socket = createConnection(link.port, "127.0.0.1")
  assert.equal(String((await once(socket, "data"))[0]), "hello")
  socket.write("data")
  assert.equal(String((await once(socket, "data"))[0]), "data")
  const closed = once(socket, "close")
  await link.close()
  await closed
  const remove = await transport.reverse("tcp:3333", "tcp:1234")
  await remove()
  assert.deepEqual(commands.slice(-4), [
    "host:transport:same",
    "reverse:forward:norebind:tcp:3333;tcp:1234",
    "host:transport:same",
    "reverse:killforward:tcp:3333",
  ])
})

test("microphone uses only the local emulator console and requires support and confirmation", async (t) => {
  const commands = []
  const port = await listen(t, (socket) => {
    socket.write("Android Console: ready\r\nOK\r\n")
    socket.on("data", (data) => {
      commands.push(data.toString().trim())
      if (data.toString().startsWith("help"))
        socket.write("avd hostmicon\r\navd hostmicoff\r\nOK\r\n")
      else socket.write(data.includes("hostmicoff") ? "KO: unavailable\r\n" : "OK\r\n")
    })
  })
  const serial = `emulator-${port}`
  for (const name of ["ADB_SERVER_SOCKET", "ANDROID_ADB_SERVER_ADDRESS"]) {
    const saved = process.env[name]
    t.after(() => {
      if (saved === undefined) delete process.env[name]
      else process.env[name] = saved
    })
    process.env[name] = "remote"
    assert.equal(await new AdbTransport(serial).emulatorMicrophone(), undefined)
    delete process.env[name]
  }
  for (const id of [
    "usb:1",
    "127.0.0.1:5555",
    "emulator-99999",
    `adb://remote:5037/${serial}`,
    "adbd://host:123",
  ]) {
    assert.equal(await new AdbTransport(id).emulatorMicrophone(), undefined)
  }
  const unsupported = await listen(t, (socket) => {
    socket.write("Android Console: ready\r\nOK\r\n")
    socket.once("data", () => socket.end("avd hostmicon\nOK\n"))
  })
  assert.equal(await new AdbTransport(`emulator-${unsupported}`).emulatorMicrophone(), undefined)
  const mic = await new AdbTransport(serial).emulatorMicrophone()
  assert(mic)
  await mic.setEnabled(true)
  await assert.rejects(mic.setEnabled(false), /did not confirm/)
  await assert.rejects(mic.setEnabled("false"), TypeError)
  assert.deepEqual(commands, ["help avd", "avd hostmicon", "avd hostmicoff"])
})

// A legacy adbd proxy, with no ADB server in the path.
function packet(command, a, b, bytes = "") {
  const body = Buffer.from(bytes)
  const header = Buffer.alloc(24)
  header.write(command)
  header.writeUInt32LE(a, 4)
  header.writeUInt32LE(b, 8)
  header.writeUInt32LE(body.length, 12)
  header.writeUInt32LE(
    body.reduce((n, v) => n + v, 0),
    16,
  )
  header.writeInt32LE(~header.readUInt32LE(), 20)
  return Buffer.concat([header, body])
}
test("direct adbd multiplexes discovery, shell and two tunnels without host:connect", async (t) => {
  const opened = []
  let connections = 0
  let active = 0
  const port = await listen(t, (socket) => {
    connections++
    active++
    socket.on("close", () => active--)
    let buffer = Buffer.alloc(0)
    const echo = new Set()
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 24 && buffer.length >= 24 + buffer.readUInt32LE(12)) {
        const cmd = buffer.toString("ascii", 0, 4)
        const id = buffer.readUInt32LE(4)
        const body = buffer.subarray(24, 24 + buffer.readUInt32LE(12))
        buffer = buffer.subarray(24 + body.length)
        if (cmd === "CNXN") {
          const reply = packet("CNXN", 0x01000000, 65535, "device::ro.product.model=Demo;\0")
          socket.write(reply.subarray(0, 25))
          setTimeout(() => socket.write(reply.subarray(25)), 8)
        } else if (cmd === "OPEN") {
          const name = body.toString()
          opened.push(name)
          socket.write(packet("OKAY", id + 10, id))
          if (name === "shell:id -u\0") socket.write(packet("WRTE", id + 10, id, "2000\n"))
          else if (name === "localabstract:echo\0") echo.add(id)
          else assert.fail(name)
        } else if (cmd === "OKAY" && !echo.has(id)) socket.write(packet("CLSE", id + 10, id))
        else if (cmd === "WRTE" && echo.has(id)) {
          socket.write(packet("OKAY", id + 10, id))
          socket.write(packet("WRTE", id + 10, id, body))
        } else if (cmd === "CLSE" && echo.has(id)) socket.write(packet("CLSE", id + 10, id))
      }
    })
  })
  const source = `adbd://127.0.0.1:${port}`
  const watch = AdbTransport.watchDevices(source)
  const [device] = (await watch.next()).value
  assert.deepEqual(device, {
    platform: "android",
    serial: `127.0.0.1:${port}`,
    targetId: source,
    state: "device",
    model: "Demo",
  })
  const transport = new AdbTransport(source)
  assert.equal(await transport.shell("id -u"), "2000")
  const tunnel = await transport.forward("localabstract:echo")
  await watch.return()
  await Promise.all(
    ["control", "video"].map(async (msg) => {
      const client = createConnection(tunnel.port, "127.0.0.1")
      client.write(msg)
      assert.equal(String((await once(client, "data"))[0]), msg)
      client.destroy()
    }),
  )
  await tunnel.close()
  await t.waitFor(() => assert.equal(active, 0))
  assert.equal(connections, 1)
  assert.deepEqual(opened, ["shell:id -u\0", "localabstract:echo\0", "localabstract:echo\0"])
})

test("invalid or truncated adbd handshake cannot produce an online device", async (t) => {
  for (const response of [
    Buffer.alloc(24),
    packet("CNXN", 0x01000000, 65535, "device::").subarray(0, 26),
    packet("CNXN", 0x01000000, 0, "device::"),
  ]) {
    const port = await listen(t, (socket) => socket.once("data", () => socket.end(response)))
    await assert.rejects(AdbTransport.listDevices(`adbd://127.0.0.1:${port}`))
  }
})
