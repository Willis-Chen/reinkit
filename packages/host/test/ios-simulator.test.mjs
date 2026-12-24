import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { mergeSimulators, prepareSimulator } from "../dist/ios-simulator.js"

const udid = "AAAAAAAA-0000-4000-A000-000000000001"
const other = "AAAAAAAA-0000-4000-A000-000000000002"
const phone = "00000000-0000000000000001"
const listed = (id) => ({ platform: "ios", serial: `ios:${id}`, model: "Runtime", state: "device" })

test("discovery lists only available booted iOS simulators, keeps USB and merges by UDID", () => {
  const sim = { udid, name: "iPhone 17", state: "Booted" }
  const json = JSON.stringify({
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-27-3": [
        { ...sim, udid: udid.toLowerCase() },
        { ...sim, udid: other },
        { ...sim, udid: phone },
        { ...sim, udid: "booted" },
        { ...sim, udid: udid.replace(/1$/, "3"), state: "Shutdown" },
        { ...sim, udid: udid.replace(/1$/, "4"), isAvailable: false },
      ],
      "com.apple.CoreSimulator.SimRuntime.watchOS-27-3": [
        { ...sim, udid: udid.replace(/1$/, "5") },
      ],
    },
  })
  assert.deepEqual(mergeSimulators([listed(phone), listed(udid)], json), [
    listed(phone),
    { ...listed(udid), model: sim.name },
    { ...listed(other), model: sim.name, needsRuntime: true },
  ])
})

test("waiting for a manual reservation is cancellable and never runs a second launcher", async () => {
  const controller = new AbortController()
  const launch = { entry: "unavailable", signal: controller.signal }
  let count = 0
  const ready = { port: 9999 }
  assert.equal(
    await prepareSimulator(udid, launch, async () => (count++ ? ready : "starting")),
    ready,
  )
  const pending = prepareSimulator(udid, launch, async () => "starting")
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
})

test("failed simulator bootstrap reports a bounded error without leaking child output", async () => {
  await assert.rejects(
    prepareSimulator(
      udid,
      { entry: "missing-runtime.mjs", signal: AbortSignal.timeout(3000) },
      async () => undefined,
    ),
    /iOS Simulator startup failed/,
  )
})

test("only known simulator startup stages cross the launcher boundary", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "reinkit-launch-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const entry = join(dir, "launcher.mjs")
  for (const stage of ["runner", "private diagnostic"]) {
    await writeFile(entry, `process.send(${JSON.stringify(stage)}); process.exitCode = 1`)
    await assert.rejects(
      prepareSimulator(udid, { entry, signal: AbortSignal.timeout(3000) }, async () => undefined),
      {
        message:
          stage === "runner"
            ? "iOS Simulator startup failed: runner"
            : "iOS Simulator startup failed",
      },
    )
  }
})
