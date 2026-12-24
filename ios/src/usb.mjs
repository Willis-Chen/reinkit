// usbmuxd is included in macOS. Use its local plist protocol only for listing
// USB attachments and opening one loopback connection to the selected runner.
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { createConnection } from "node:net"

const physical = /^(?:[0-9A-F]{8}-[0-9A-F]{16}|[0-9A-F]{40})$/
const plist = (input, format) =>
  execFileSync("/usr/bin/plutil", ["-convert", format, "-o", "-", "-"], {
    input,
    timeout: 3000,
    maxBuffer: 4 * 1024 * 1024,
  })
export function decodePlist(bytes) {
  // Network peers may include opaque address data that is not representable in JSON.
  const xml = plist(bytes, "xml1")
    .toString()
    .replace(/<data>[\s\S]*?<\/data>/g, "<string/>")
  return JSON.parse(plist(xml, "json"))
}

// Drain partial reads. Reattaching a readable listener with unconsumed data
// can starve the event loop before the next TCP segment is delivered.
export function readBytes(socket, size) {
  return new Promise((resolve, reject) => {
    const result = Buffer.allocUnsafe(size)
    let offset = 0
    function cleanup() {
      socket.off("readable", read)
      socket.off("end", close)
      socket.off("close", close)
      socket.off("error", close)
    }
    function close() {
      cleanup()
      reject(new Error("Connection closed"))
    }
    function read() {
      while (offset < size && socket.readableLength) {
        const chunk = socket.read(Math.min(size - offset, socket.readableLength))
        if (!chunk) break
        offset += chunk.copy(result, offset)
      }
      if (offset === size) {
        cleanup()
        resolve(result)
      } else if (socket.readableEnded || socket.destroyed) close()
    }
    socket.on("readable", read)
    socket.once("close", close)
    socket.once("end", close)
    socket.once("error", close)
    read()
  })
}

function encodeRequest(message) {
  const body = plist(
    JSON.stringify({
      ClientVersionString: "ReinKit",
      ProgName: "ReinKit",
      kLibUSBMuxVersion: 3,
      ...message,
    }),
    "xml1",
  )
  const head = Buffer.alloc(16)
  for (const [i, value] of [body.length + 16, 1, 8, 1].entries()) head.writeUInt32LE(value, i * 4)
  return Buffer.concat([head, body])
}

async function mux(path = "/var/run/usbmuxd", packet, open = false) {
  const socket = createConnection(path)
  socket.on("error", () => socket.destroy())
  socket.setTimeout(2500, () => socket.destroy())
  try {
    await once(socket, "connect")
    socket.write(packet)
    const header = await readBytes(socket, 16)
    const size = header.readUInt32LE()
    if (
      size < 17 ||
      size > 1024 * 1024 ||
      header.readUInt32LE(4) !== 1 ||
      header.readUInt32LE(8) !== 8 ||
      header.readUInt32LE(12) !== 1
    )
      throw new Error("Invalid usbmuxd reply")
    const reply = await readBytes(socket, size - 16)
    if (!open) {
      socket.destroy()
      return decodePlist(reply)
    }
    if (JSON.parse(plist(reply, "json")).Number !== 0) throw new Error("USB runner not listening")
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

export async function attached(path) {
  const { DeviceList } = await mux(path, encodeRequest({ MessageType: "ListDevices" }))
  return DeviceList.filter((d) => d.Properties.ConnectionType === "USB")
    .map((d) => ({
      udid: d.Properties.SerialNumber.toUpperCase(),
      id: d.DeviceID,
      ...(path && { path }),
    }))
    .filter((d) => physical.test(d.udid) && Number.isSafeInteger(d.id))
}

export function chooseDevice(devices, udid) {
  if (udid && !physical.test(udid))
    throw new Error("请填写 iPhone 的硬件 UDID，模拟器请用 make ios-start")
  if (!devices.length)
    throw new Error("未检测到 USB 设备。请接线、解锁 iPhone 并在手机上确认信任此 Mac。")
  if (!udid && devices.length !== 1) throw new Error("检测到多台 USB 设备，请指定 UDID。")
  const selected = udid ? devices.find((d) => d.udid === udid) : devices[0]
  if (!selected) throw new Error("指定的 iPhone 未通过 USB 连接。")
  return selected
}

// The service is not listening until Xcode finishes installing the Runner.
// Reuse the same Connect request across startup probes for this one phone.
export function usbConnector(device, port) {
  const packet = encodeRequest({
    MessageType: "Connect",
    DeviceID: device.id,
    PortNumber: ((port & 255) << 8) | (port >>> 8),
  })
  return () => mux(device.path, packet, true)
}
