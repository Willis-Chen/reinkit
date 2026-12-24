import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"

const adb = (...args) =>
  execFileSync(
    process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, "platform-tools", "adb") : "adb",
    args,
    { encoding: "utf8", timeout: 15000 },
  ).trim()

const shell = (serial, ...args) => adb("-s", serial, "shell", ...args)

export function checkEmulators(serials) {
  assert(serials.length && new Set(serials).size === serials.length)
  for (const serial of serials) {
    assert.match(serial, /^emulator-\d+$/)
    const [avd] = adb("-s", serial, "emu", "avd", "name").split(/\r?\n/)
    assert.match(avd, /^ReinKit_[\d_]+_ARM64$/)
    assert.equal(shell(serial, "id", "-u"), "2000")
    assert.equal(shell(serial, "getenforce"), "Enforcing")
  }
  const forwards = () =>
    adb("forward", "--list")
      .split(/\r?\n/)
      .filter((line) => serials.includes(line.split(" ")[0]))
      .sort()
      .join()
  const before = forwards()
  return () => assert(forwards() === before, "ADB forwards changed")
}

export async function checkRuntime(session) {
  const cap = (await session.describe()).capabilities["android.companion"]
  assert.equal(cap.state, "ready")
  assert.equal(cap.constraints.shellUid, 2000)
  assert(cap.constraints.appUid >= 10000)
}

export function startFixture(serial, motion, seconds) {
  assert.match(
    shell(
      serial,
      "am",
      "start",
      "-W",
      "-f",
      "0x10008000",
      "-n",
      "dev.reinkit.companion/.ui.UiFixtureActivity",
      "--es",
      "motion",
      motion,
      "--ei",
      "motionSeconds",
      String(seconds),
    ),
    /Status:\s*ok/,
  )
}

export function counters(serial) {
  const data = shell(serial, "run-as", "dev.reinkit.companion", "cat", "files/reinkit-counters.txt")
  return Object.fromEntries(
    data.split(" ").map((field) => {
      const [k, v] = field.split("=")
      return [k, Number(v)]
    }),
  )
}

export function quantiles(data) {
  const sorted = data.toSorted((a, b) => a - b)
  return [0.5, 0.95, 0.99, 1].map((q) =>
    Number(sorted[Math.ceil(q * sorted.length) - 1]?.toFixed(2)),
  )
}

export function surfaceMemory(serial) {
  const pid = shell(serial, "pidof", "surfaceflinger")
  assert.match(pid, /^\d+$/)
  const report = shell(serial, "dumpsys", "meminfo", pid)
  const match = /^\s*Native Heap\s+(\d+)\s+(\d+)\s+/m.exec(report)
  assert(match, "missing SurfaceFlinger native heap PSS and private dirty counters")
  return { pid, pssKiB: Number(match[1]), dirtyKiB: Number(match[2]) }
}
