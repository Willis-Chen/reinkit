import { join } from "node:path"
import {
  HarmonyDevice,
  HdcTransport,
  harmonyDriverStatus,
  importHarmonyDriver,
  prepareHarmonyDriver,
} from "@reinkit/host"

async function main() {
  const {
    SOURCE = HdcTransport.localServer,
    TARGET,
    PACKAGE,
    DRIVER,
    JAVA_HOME,
    HDC_PATH,
    EXCLUSIVE,
  } = process.env
  const cmd = process.argv[2]
  if (cmd === "driver-import") {
    if (!PACKAGE) throw new Error("PACKAGE_REQUIRED")
    const d = await importHarmonyDriver(PACKAGE)
    console.log("Verified hosScrcpy", d.version, d.sha256)
    return
  }
  if (cmd === "list") {
    for (const device of await HdcTransport.listDevices(SOURCE))
      console.log(device.state, device.targetId)
    return
  }
  if (!TARGET) throw new Error("TARGET_REQUIRED")
  const transport = new HdcTransport(TARGET)
  const device = new HarmonyDevice(transport)
  if (cmd === "doctor") {
    // Probe capability selection only. Never start a capture or create a forward here.
    const session = await device.openSession({ permissions: ["display.stream"], required: [] })
    let video
    try {
      const { capabilities } = await session.describe()
      video = capabilities["display.stream"]
    } finally {
      await session.close()
    }
    console.log(
      JSON.stringify(
        {
          device: await device.probe(),
          drivers: await harmonyDriverStatus(),
          transport: transport.source.startsWith("hdcd://") ? "connect" : "hdc-server",
          video: { adapter: video?.state, reason: video?.reason, streamTested: false },
        },
        null,
        2,
      ),
    )
    return
  }
  if (cmd === "prepare") {
    if (!JAVA_HOME || !HDC_PATH || !DRIVER) throw new Error("JAVA_HOME_HDC_PATH_DRIVER_REQUIRED")
    if (transport.source.startsWith("hdcd://")) throw new Error("DEDICATED_LOCAL_USB_REQUIRED")
    await prepareHarmonyDriver(
      { source: transport.source, key: transport.serial },
      await device.probe(),
      {
        version: DRIVER,
        javaHome: JAVA_HOME,
        hdc: HDC_PATH,
        workerSource: join(import.meta.dirname, "HarmonyCapture.java"),
        exclusive: EXCLUSIVE === "1",
      },
    )
    console.log("Prepared local video worker. Device capture starts only on a video subscription.")
    return
  }
  if (cmd !== "verify") throw new Error("UNKNOWN_COMMAND")
  const session = await device.openSession({
    permissions: ["ui.observe"],
    required: ["ui.observe"],
  })
  try {
    const { width, height, nodes } = await session.observe({ surfaceId: "main" })
    const { capabilities } = await session.describe()
    if (capabilities.control?.state === "ready" || !nodes?.length)
      throw new Error("UNEXPECTED_OBSERVATION")
    console.log(
      JSON.stringify({
        width,
        height,
        nodes: nodes.length,
        control: false,
      }),
    )
  } finally {
    await session.close()
  }
}
main().catch((err) => {
  const code = String(err.detail?.data?.code ?? err.code ?? err.message)
  console.error(/^[A-Z_]+$/.test(code) ? code : "HARMONY_OPERATION_FAILED")
  process.exitCode = 1
})
