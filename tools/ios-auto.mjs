import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { IOSDevice } from "@reinkit/host"
import { installFixture } from "./ios-fixture.mjs"
import { requireBootedSimulator } from "./ios-simulator.mjs"

const udid = process.argv[2]?.toUpperCase()
const serial = requireBootedSimulator(udid)
const file = join(homedir(), ".reinkit", "ios", `${udid}.json`)
assert(!existsSync(file), "Stop the dedicated simulator Runtime before testing auto-start")
const match = (await IOSDevice.discover()).filter((device) => device.serial === serial)
assert.equal(match.length, 1)
assert.equal(match[0].needsRuntime, true)
assert(!existsSync(file), "Discovery must not start a Runtime")
await installFixture(udid)
execFileSync("apps/monitor/macos/build/Smoke.app/Contents/MacOS/Monitor", [serial, "--ios-auto"], {
  stdio: "inherit",
  timeout: 270000,
})
for (let i = 0; i < 50 && existsSync(file); i++) await sleep(200)
assert(!existsSync(file), "Managed Runtime was not removed")
requireBootedSimulator(udid)
