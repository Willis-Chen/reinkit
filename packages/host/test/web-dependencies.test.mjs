import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { BrowserDevice, installWebDependencies, webDependencies } from "@reinkit/host"
import { installWebEncoder } from "../dist/ffmpeg.js"

function isolated(t, offline) {
  const home = mkdtempSync(join(tmpdir(), "web deps-"))
  const env = { ...process.env }
  const changes = {
    HOME: home,
    USERPROFILE: home,
    PATH: home,
    PLAYWRIGHT_BROWSERS_PATH: join(home, "browsers"),
    REINKIT_OFFLINE: offline ? "1" : "0",
  }
  Object.assign(process.env, changes)
  t.after(() => {
    for (const key of Object.keys(changes)) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
    rmSync(home, { recursive: true, force: true })
  })
  return home
}

test("Web dependency discovery and offline failures are local, opt-in and independent of devices", async (t) => {
  const home = isolated(t, true)
  const { browsers, libx264 } = await webDependencies()
  assert.equal(libx264, false)
  assert.deepEqual(
    browsers.filter((b) => b.installed),
    [],
  )
  await assert.rejects(installWebDependencies("unknown"), /BROWSER_REQUIRED/)
  await assert.rejects(installWebDependencies(), /BROWSER_REQUIRED/)
  const open = (source) =>
    new BrowserDevice("test", { url: "http://localhost", ...source }).openSession({
      permissions: ["ui.observe"],
      required: [],
    })
  await assert.rejects(open({ installMissing: true, monitor: "watch" }), /FFMPEG_REQUIRED/)
  await assert.rejects(open({ installMissing: true }), /BROWSER_REQUIRED/)
  await assert.rejects(open({}), /Executable doesn't exist/)
  assert(!existsSync(join(home, ".reinkit")))
})

test(
  "a truncated encoder download is discarded before execution",
  {
    skip:
      !["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch),
  },
  async (t) => {
    const home = isolated(t, false)
    const response = new Response("broken")
    Object.defineProperty(response, "url", { value: "https://example.invalid/ffmpeg" })
    t.mock.method(globalThis, "fetch", async () => response)
    await assert.rejects(
      installWebEncoder(),
      (error) =>
        error.message === "FFMPEG_REQUIRED" && error.cause?.message === "CHECKSUM_MISMATCH",
    )
    assert.deepEqual(readdirSync(join(home, ".reinkit/cache/ffmpeg")), [])
  },
)
