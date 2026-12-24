import { execFileSync } from "node:child_process"
import { createInterface } from "node:readline/promises"
import { chooseTeam, phones, readyPhone, signingTeams } from "../ios/src/physical.mjs"

const resolve = process.argv[4] === "--resolve"
// In --resolve mode stdout is reserved for the pinned, validated pair consumed by Make.
const report = resolve ? console.error : console.log
let terminal

async function select(title, explicit, values) {
  if (explicit || values.length < 2 || !resolve || !process.stdin.isTTY || !process.stderr.isTTY)
    return explicit?.toUpperCase()
  terminal ??= createInterface({ input: process.stdin, output: process.stderr })
  const index = (
    await terminal.question(`请选择${title}编号 (1–${values.length})，回车取消 > `)
  ).trim()
  if (!/^[1-9]\d*$/.test(index) || !values[Number(index) - 1])
    throw new Error("没有选择有效编号，已取消。")
  return values[Number(index) - 1]
}

try {
  report(execFileSync("xcodebuild", ["-version"], { encoding: "utf8" }).trim())
  const devices = await phones()
  const teams = signingTeams()
  report("USB 设备", devices.length, "可用的开发签名团队", teams.length)
  for (const [i, device] of devices.entries()) {
    const model = device.model ?? "USB"
    const ios = device.version ? ` · iOS ${device.version}` : ""
    report(`[${i + 1}] ${model}${ios} · ${device.udid}`)
    if (device.issue && devices.length > 1) report("   ", device.issue)
  }
  if (teams.length > 1) for (const [i, team] of teams.entries()) report(`[${i + 1}] TEAM=${team}`)
  if (!devices.length && !teams.length && !process.argv[3])
    report(
      "未找到开发证书。在 Xcode 的 Apple Accounts → Manage Certificates 中添加 Apple Development，或指定 TEAM=团队ID。",
    )
  const id = await select(
    "设备",
    process.argv[2],
    devices.map((device) => device.udid),
  )
  const usb = readyPhone(devices, id)
  const team = chooseTeam(teams, await select("团队", process.argv[3], teams))
  report("已选中设备", usb.udid.slice(-6), "和签名团队，实际安装和签名在启动时检查。")
  if (resolve) console.log(`${usb.udid}:${team}`)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  terminal?.close()
}
