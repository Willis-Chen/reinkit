import assert from "node:assert/strict"
import { once } from "node:events"
import { createConnection, createServer } from "node:net"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { IOSDevice } from "@reinkit/host"
import { chooseTeam, inspectPhone, readyPhone } from "../src/physical.mjs"
import { observerChannel, runnerVideo } from "../src/runner.mjs"
import { chooseDevice, readBytes } from "../src/usb.mjs"

async function pair(t) {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const client = createConnection(server.address().port, "127.0.0.1")
  const [peer] = await once(server, "connection")
  t.after(() => {
    peer.destroy()
    client.destroy()
    server.close()
  })
  return { peer, client }
}

async function next(socket) {
  const size = (await readBytes(socket, 4)).readUInt32BE()
  return JSON.parse(await readBytes(socket, size))
}
function frame(payload, binary = false) {
  const header = Buffer.alloc(4)
  header.writeUInt32BE(payload.length + (binary ? 0x80000000 : 0))
  return Buffer.concat([header, payload])
}

test("runner exchanges serialize snapshots and recover fragmented video across many TCP segments", async (t) => {
  const { peer, client } = await pair(t)
  const request = observerChannel(client)
  const one = request(),
    two = request({ type: "video.frame" })
  assert.deepEqual(await next(peer), { type: "observe" })
  const error = frame(Buffer.from('{"error":"UI_CHANGED"}'))
  peer.write(error.subarray(0, 2))
  await turn()
  peer.write(error.subarray(2))
  await assert.rejects(one, /UI_CHANGED/)
  assert.deepEqual(await next(peer), { type: "video.frame" })
  const bytes = Buffer.alloc(270000, 42)
  const packet = frame(bytes, true)
  for (let i = 0; i < packet.length; i += 8191) {
    peer.write(packet.subarray(i, i + 8191))
    await turn()
  }
  assert((await two).equals(bytes))
  const bad = request()
  await next(peer)
  peer.write(frame(Buffer.from("malformed")))
  await assert.rejects(bad, /OBSERVER_CLOSED/)
  await assert.rejects(request(), /OBSERVER_CLOSED/)
})

test("EOF cannot turn a partial response into an action result", async (t) => {
  const { peer, client } = await pair(t)
  const value = observerChannel(client)()
  await next(peer)
  peer.end(Buffer.from([0, 0, 0, 20, 0]))
  await assert.rejects(value, /OBSERVER_CLOSED/)
})

test("iPhone selection is explicit when devices or signing teams are ambiguous", () => {
  const usb = { udid: "00000001-0000000000000002", id: 1 }
  const other = { udid: "00000003-0000000000000004", id: 2 }
  assert.throws(() => chooseDevice([]))
  assert.throws(() => chooseDevice([usb, other]))
  assert.throws(() => chooseDevice([usb], other.udid))
  assert.equal(chooseDevice([usb]), usb)
  assert.equal(chooseDevice([usb, other], other.udid), other)
  assert.throws(() => chooseTeam([]))
  assert.throws(() => chooseTeam(["ABCDE12345", "ABCDE12346"]))
  assert.throws(() => chooseTeam([], "invalid"))
  assert.equal(chooseTeam(["ABCDE12345"]), "ABCDE12345")
  assert.equal(chooseTeam([], "ABCDE12345"), "ABCDE12345")
  assert.doesNotThrow(() => new IOSDevice(`ios:${usb.udid}`))
  assert.throws(() => new IOSDevice("ios:auto"))
})

test("physical selection matches the hardware UDID across CoreDevice versions and rejects stale peers", () => {
  const usb = { udid: "00000001-000000000000ABCD", id: 7 }
  const hardware = {
    udid: usb.udid.toLowerCase(),
    reality: "physical",
    deviceType: "iPhone",
    marketingName: "iPhone 17",
  }
  const device = {
    properties: {
      hardware,
      connection: { pairingState: "paired" },
      software: { osVersionNumber: { stringValue: "27.3" } },
    },
  }
  const pick = (...peers) => readyPhone([inspectPhone(usb, peers)])
  const stale = { hardwareProperties: { ...hardware, udid: "00000001-0000000000000000" } }
  assert.throws(() => pick(stale), /未识别/)
  const result = pick(stale, device)
  assert.equal(result.model, "iPhone 17")
  assert.equal(result.version, "27.3")
  assert.equal(result.id, 7)
  const legacy = { hardwareProperties: hardware, deviceProperties: { osVersionNumber: "17.5" } }
  assert.equal(pick(legacy).version, "17.5")
  assert.throws(
    () => pick({ ...legacy, hardwareProperties: { ...hardware, reality: "simulated" } }),
    /iPhone/,
  )
  assert.throws(
    () => pick({ ...legacy, hardwareProperties: { ...hardware, deviceType: "iPad" } }),
    /iPhone/,
  )
  assert.throws(
    () => pick({ ...legacy, connectionProperties: { pairingState: "unpaired" } }),
    /配对/,
  )
  assert.throws(() => pick({ ...legacy, deviceProperties: { osVersionNumber: "16.4" } }), /iOS 17/)
  assert.throws(
    () => pick({ ...legacy, deviceProperties: { developerModeStatus: "disabled" } }),
    /开发者模式/,
  )
})

test("closing a video after transport loss releases locally, but live Runner failures propagate", async (t) => {
  for (const failure of ["disconnect", "duringStop", "runner"]) {
    const { peer, client } = await pair(t)
    const opening = runnerVideo(
      observerChannel(client),
      { codec: "avc1", bitrate: 1000000 },
      () => {},
      () => {},
    )
    assert.equal((await next(peer)).type, "video.start")
    const first = Buffer.alloc(25)
    first.writeUInt32BE(780)
    first.writeUInt32BE(1688, 4)
    first.writeUInt32BE(0x80000005, 8)
    peer.write(frame(first, true))
    const video = await opening
    video.attached()
    if (failure === "disconnect") {
      client.destroy()
      await video.close()
      continue
    }
    const closing = video.close()
    assert.equal((await next(peer)).type, "video.stop")
    if (failure === "duringStop") {
      peer.destroy()
      await closing
    } else {
      peer.write(frame(Buffer.from('{"error":"XCTEST_FAILED"}')))
      await assert.rejects(closing, /XCTEST_FAILED/)
    }
  }
})
