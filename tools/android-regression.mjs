import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"

const [, , serial, ...requested] = process.argv
assert(/^emulator-\d+$/.test(serial ?? ""), "Explicit emulator serial required")
const adb = (...args) =>
  execFileSync(
    process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, "platform-tools", "adb") : "adb",
    ["-s", serial, ...args],
    { encoding: "utf8", timeout: 15000 },
  ).trim()
const name = adb("emu", "avd", "name").split(/\r?\n/)[0]
assert(/^(?:ReinKit|Reach)_[\d_]+_ARM64$/.test(name), "Only for dedicated ReinKit AVDs")
assert.equal(adb("shell", "id -u"), "2000")
assert.equal(adb("shell", "getenforce"), "Enforcing")
assert.equal(adb("shell", "getprop ro.product.cpu.abi"), "arm64-v8a")
console.log(serial, name, "API", adb("shell", "getprop ro.build.version.sdk"), "non-root Enforcing")
const tests = {
  restart: ["android-runtime", "restart", serial],
  companion: ["android-runtime", "companion", serial],
  lifecycle: ["android-runtime", "verify", serial],
  device: ["device-regression", serial],
  input: ["input-regression", serial],
  session: ["session-regression", serial, "--renew"],
  ui: ["ui-regression", serial],
  ime: ["ime-regression", serial],
  video: ["video-verify", serial],
  geometry: ["video-geometry", serial],
  secure: ["video-secure", serial],
  audio: ["audio-verify", serial, "status"],
  network: ["network-verify", serial, "status"],
  files: ["file-verify", serial],
  apps: ["application-regression", serial],
  diagnostics: ["diagnostics-regression", serial],
  duplex: ["duplex-regression", serial],
}
const failures = []
for (const test of requested.length ? requested : Object.keys(tests)) {
  assert(Object.hasOwn(tests, test), "Unknown check")
  const [script, ...args] = tests[test]
  try {
    execFileSync(process.execPath, [`tools/${script}.mjs`, ...args], {
      stdio: "inherit",
      timeout: 180000,
      env: {
        ...process.env,
        ANDROID_SERIAL: serial,
        PATH: process.env.JAVA_HOME
          ? `${join(process.env.JAVA_HOME, "bin")}:${process.env.PATH}`
          : process.env.PATH,
      },
    })
    console.log("PASS", test)
  } catch {
    failures.push(test)
    console.log("FAIL", test)
    if (test === "restart") break
  }
}
if (failures.length) process.exitCode = 1
