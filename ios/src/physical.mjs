import { execFile, execFileSync } from "node:child_process"
import { X509Certificate } from "node:crypto"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { attached, chooseDevice } from "./usb.mjs"

const run = promisify(execFile)

const teamId = /^[A-Z0-9]{10}$/

export function signingTeams() {
  const read = (...args) =>
    execFileSync("/usr/bin/security", args, { encoding: "utf8", timeout: 5000 })
  const valid = read("find-identity", "-v", "-p", "codesigning")
  if (!valid.includes("Apple Development")) return []
  const certs = read("find-certificate", "-a", "-c", "Apple Development", "-p")
  const teams = new Set()
  for (const pem of certs.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ??
    []) {
    const cert = new X509Certificate(pem)
    if (!valid.includes(cert.fingerprint.replaceAll(":", ""))) continue
    const team = cert.subject.match(/^OU=([A-Z0-9]{10})$/m)?.[1]
    if (team) teams.add(team)
  }
  return [...teams]
}

export function chooseTeam(teams, team) {
  if (team && !teamId.test(team)) throw new Error("TEAM 需要 10 位 Apple 开发团队 ID")
  if (team) return team
  if (teams.length === 1) return teams[0]
  throw new Error(
    teams.length
      ? "存在多个开发团队，请指定 TEAM=团队ID。"
      : "请在 Xcode 设置的 Apple Accounts 中登录，选择团队并在 Manage Certificates 中创建 Apple Development 证书，或指定 TEAM=团队ID 自动签名。",
  )
}

// Xcode also lists simulators, network peers and previously paired devices.
// Only enrich a live USB attachment with the matching hardware UDID.
export function inspectPhone(usb, devices) {
  const info = devices.find(
    (d) => (d.properties?.hardware?.udid ?? d.hardwareProperties?.udid)?.toUpperCase() === usb.udid,
  )
  if (!info)
    return {
      ...usb,
      issue: "Xcode 尚未识别该设备。请解锁 iPhone，在 Xcode 的 Devices and Simulators 中完成配对。",
    }
  const hardware = info.properties?.hardware ?? info.hardwareProperties
  const software = info.properties?.software ?? info.deviceProperties
  const pairing =
    info.properties?.connection?.pairingState ?? info.connectionProperties?.pairingState
  const version = software?.osVersionNumber?.stringValue ?? software?.osVersionNumber
  const developer =
    software?.developerModeStatus ??
    info.properties?.state?.developerModeStatus ??
    info.deviceProperties?.developerModeStatus
  if (
    hardware.reality === "simulated" ||
    !(hardware.deviceType === "iPhone" || hardware.productType?.startsWith("iPhone"))
  )
    return { ...usb, issue: "所选 USB 设备不是 iPhone，请连接 iPhone。" }
  const model = hardware.marketingName || hardware.productType || "iPhone"
  let issue
  if (pairing && pairing !== "paired") issue = "请先解锁 iPhone 并完成与 Xcode 的配对。"
  else if (Number.parseInt(version, 10) < 17) issue = "ReinKit 需要 iOS 17 或更高版本。"
  else if (developer === "disabled")
    issue = "请在 iPhone 的设置 → 隐私与安全性中启用开发者模式并按提示重启。"
  return { ...usb, model, version, issue }
}

export async function phones() {
  const devices = await attached()
  if (!devices.length) return []
  let list
  try {
    const { stdout } = await run(
      "xcrun",
      ["devicectl", "list", "devices", "--timeout", "8", "--quiet", "--json-output", "/dev/stdout"],
      { timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
    )
    list = JSON.parse(stdout).result.devices
    if (!Array.isArray(list)) throw new Error("Missing Xcode device list")
  } catch {
    throw new Error(
      "无法读取 Xcode 设备列表。请检查完整 Xcode 工具链和 xcrun devicectl list devices。",
    )
  }
  return devices.map((usb) => inspectPhone(usb, list))
}

export function readyPhone(devices, udid) {
  const usb = chooseDevice(devices, udid)
  if (usb.issue) throw new Error(usb.issue)
  return usb
}

export async function selectPhone(udid, team) {
  const usb = readyPhone(await phones(), udid)
  return { usb, team: chooseTeam(team ? [] : signingTeams(), team) }
}

// Called only by the explicit physical-device entry. Never change the Xcode
// project or store signing keys. Keep each device's derived data independent.
export async function provision({ usb, team }, signal) {
  const derived = join(import.meta.dirname, "../build", `Phone-${usb.udid}-${team}`)
  const bundle = `dev.reinkit.${team.toLowerCase()}.observer`
  const project = join(import.meta.dirname, "../ReinKit.xcodeproj")
  console.log("正在通过 Xcode 自动签名。如有提示，请在设备上确认信任并开启开发者模式。")
  try {
    await run(
      "xcodebuild",
      [
        "-quiet",
        "-project",
        project,
        "-scheme",
        "ReinKit",
        "-destination",
        `platform=iOS,id=${usb.udid}`,
        "-derivedDataPath",
        derived,
        "-allowProvisioningUpdates",
        "-allowProvisioningDeviceRegistration",
        `DEVELOPMENT_TEAM=${team}`,
        `PRODUCT_BUNDLE_IDENTIFIER=${bundle}`,
        "build-for-testing",
      ],
      { signal, timeout: 240000, maxBuffer: 8 * 1024 * 1024 },
    )
  } catch (error) {
    if (signal.aborted) throw new Error("已取消真机启动")
    const reason = `${error.stdout} ${error.stderr}`
    if (/developer mode/i.test(reason))
      throw new Error("请在 iPhone 的设置 → 隐私与安全性中启用开发者模式并按提示重启。")
    if (/locked|pairing|destination|not available/i.test(reason))
      throw new Error("请解锁 iPhone，在 Xcode 中完成配对并检查设备系统版本是否受支持。")
    if (/provision|signing|certificate|account|development team/i.test(reason))
      throw new Error("签名失败。请检查 Xcode 账号、团队及设备注册权限，必要时传入 TEAM=团队ID。")
    throw new Error(
      "iPhone 构建失败，请用 Xcode 打开 ios/ReinKit.xcodeproj 检查运行目标与构建诊断。",
    )
  }
  const products = join(derived, "Build/Products")
  const { stdout } = await run("xcrun", ["--sdk", "iphoneos", "--show-sdk-version"], { signal })
  const filename = `ReinKit_iphoneos${stdout.trim()}-arm64.xctestrun`
  if (!(await readdir(products)).includes(filename))
    throw new Error("未生成预期的 iPhone XCTest 测试计划")
  return { plan: join(products, filename), usb: chooseDevice(await attached(), usb.udid) }
}
