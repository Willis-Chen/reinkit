import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import test from "node:test"
import { attached, decodePlist, readBytes, usbConnector } from "../src/usb.mjs"

// Exercise the production plist codec and framing against a local stand-in for
// usbmuxd. No live device or developer account is needed.
async function daemon(t) {
  const directory = await mkdtemp("/tmp/reinkit-usb-")
  const path = `${directory}/mux`
  const server = createServer()
  server.listen(path)
  await once(server, "listening")
  const peers = []
  t.after(async () => {
    for (const peer of peers) peer.destroy()
    server.close()
    await rm(directory, { recursive: true, force: true })
  })
  async function reply(xml, extra = "", version = 1) {
    const [peer] = await once(server, "connection")
    peers.push(peer)
    const header = await readBytes(peer, 16)
    assert.deepEqual(
      [4, 8, 12].map((offset) => header.readUInt32LE(offset)),
      [1, 8, 1],
    )
    const request = decodePlist(await readBytes(peer, header.readUInt32LE() - 16))
    const body = Buffer.from(`<plist version="1.0"><dict>${xml}</dict></plist>`)
    header.writeUInt32LE(16 + body.length)
    header.writeUInt32LE(version, 4)
    peer.write(Buffer.concat([header, body, Buffer.from(extra)]))
    return request
  }
  return { path, reply }
}

test("USB discovery excludes network peers and preserves bytes after Connect", async (t) => {
  const { path, reply } = await daemon(t)
  const devices = attached(path)
  const list = await reply(`<key>DeviceList</key><array>
    <dict><key>DeviceID</key><integer>8</integer><key>Properties</key><dict>
      <key>SerialNumber</key><string>00000001-000000000000abcd</string>
      <key>ConnectionType</key><string>USB</string></dict></dict>
    <dict><key>DeviceID</key><integer>9</integer><key>Properties</key><dict>
      <key>SerialNumber</key><string>00000001-000000000000abcd</string>
      <key>ConnectionType</key><string>Network</string>
      <key>NetworkAddress</key><data>AQID</data></dict></dict></array>`)
  assert.equal(list.MessageType, "ListDevices")
  const usb = await devices
  assert.deepEqual(usb, [{ id: 8, udid: "00000001-000000000000ABCD", path }])
  const connection = usbConnector(usb[0], 0xc123)()
  const request = await reply("<key>Number</key><integer>0</integer>", "challenge")
  assert.equal(request.MessageType, "Connect")
  assert.equal(request.DeviceID, 8)
  assert.equal(request.PortNumber, 0x23c1)
  const socket = await connection
  t.after(() => socket.destroy())
  assert.equal((await readBytes(socket, 9)).toString(), "challenge")
})

test("USB refuses malformed responses and failed connections", async (t) => {
  const { path, reply } = await daemon(t)
  const bad = assert.rejects(attached(path), /Invalid usbmuxd reply/)
  await reply("", "", 0)
  await bad
  const refused = assert.rejects(usbConnector({ id: 7, path }, 50000)(), /not listening/)
  await reply("<key>Number</key><integer>3</integer>")
  await refused
})
