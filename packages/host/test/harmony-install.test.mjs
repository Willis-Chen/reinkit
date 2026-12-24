import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { installHarmonyDriver } from "@reinkit/host"

test("explicit Harmony installation pins the upstream release and never caches bad responses", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "reinkit-jar-"))
  const cache = join(dir, "cache")
  const env = { ...process.env }
  t.after(() => {
    for (const key of ["REINKIT_HARMONY_CACHE", "REINKIT_OFFLINE"]) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
    rmSync(dir, { recursive: true, force: true })
  })
  process.env.REINKIT_HARMONY_CACHE = cache
  const calls = []
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(url)
    const response = new Response("truncated")
    Object.defineProperty(response, "url", { value: url })
    return response
  })
  process.env.REINKIT_OFFLINE = "1"
  await assert.rejects(installHarmonyDriver(), /DRIVER_OFFLINE/)
  process.env.REINKIT_OFFLINE = "0"
  await assert.rejects(installHarmonyDriver("latest"), /DRIVER_UNSUPPORTED/)
  await assert.rejects(installHarmonyDriver(), /DRIVER_UNTRUSTED/)
  await assert.rejects(installHarmonyDriver("1.0.18-beta"), /DRIVER_UNTRUSTED/)
  assert.deepEqual(calls, [
    "https://gitcode.com/OpenHarmonyToolkitsPlaza/HOScrcpy/releases/download/v1.0.18-beta/hosScrcpy-1.0.20-beta.jar",
    "https://gitcode.com/OpenHarmonyToolkitsPlaza/HOScrcpy/releases/download/v1.0.16-beta/hosScrcpy-1.0.18-beta.jar",
  ])
  assert(!existsSync(cache))
})
