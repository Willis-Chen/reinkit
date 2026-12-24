import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import test from "node:test"
import { promisify } from "node:util"
import { BrowserDevice, sharedBrowsers } from "@reinkit/host"
import { chromium } from "playwright-core"
import { fixture, grants } from "./fixture.mjs"

test("native Web wall displays two real targets and returns ownership on exit", async (t) => {
  const dir = await mkdtemp("/tmp/reinkit-wall-")
  process.env.REINKIT_WEB_DIR = dir
  const { url } = await fixture(t)
  const browser = await chromium.launch({ chromiumSandbox: true })
  const sessions = []
  try {
    async function target(monitor) {
      const context = await browser.newContext({
        viewport:
          monitor === "takeover" ? { width: 1920, height: 1080 } : { width: 1280, height: 720 },
      })
      const page = await context.newPage()
      await page.goto(url)
      if (monitor === "takeover") {
        // Keep the same target visible both at fit-to-window and after local panning at 100%.
        await page.locator("#ok").evaluate((button) => {
          button.addEventListener("click", () => document.querySelector("input").focus())
          Object.assign(button.style, { position: "fixed", left: "42vw", top: "42vh" })
        })
        await (await context.newPage()).goto(`${url}/second`)
      }
      const session = await new BrowserDevice("web", {
        context,
        origins: [url],
        monitor,
      }).openSession(grants)
      sessions.push(session)
      return { page, session }
    }
    const { page, session } = await target("takeover")
    const [{ serial }] = await sharedBrowsers()
    const other = await target("watch")
    const second = (await sharedBrowsers()).find((item) => item.serial !== serial)
    const { x, y, width, height } = await page.locator("#ok").boundingBox()
    const size = page.viewportSize()
    const result = await promisify(execFile)(
      "apps/monitor/macos/build/Smoke.app/Contents/MacOS/Monitor",
      [
        "--web-only",
        serial,
        second.serial,
        String((x + width / 2) / size.width),
        String((y + height / 2) / size.height),
      ],
      { timeout: 60000, env: { ...process.env, REINKIT_WEB_DEMO_URL: url } },
    ).catch((error) => {
      throw new Error(`${error.stdout} ${error.stderr.slice(-500)}`)
    })
    assert.match(result.stdout, /PASS Web wall/)
    assert.match(result.stdout, /PASS background click clears focus/)
    assert.match(result.stdout, /PASS Web selection cleared without fallback/)
    assert.match(result.stdout, /PASS Web creation/)
    assert.match(result.stdout, /PASS Web navigation/)
    assert.match(result.stdout, /PASS focused Web keyboard/)
    assert.equal(await page.locator("input").first().inputValue(), "a中👩‍💻")
    assert.equal(await other.page.locator("input").first().inputValue(), "")
    assert.match(result.stdout, /PASS free layout/)
    assert.match(result.stdout, /PASS Web 100% viewport/)
    assert.deepEqual(
      (await sharedBrowsers()).map((d) => d.serial).sort(),
      [serial, second.serial].sort(),
    )
    assert.equal(await page.evaluate(() => window.hits.length), 2)
    assert.deepEqual(page.viewportSize(), size)
    assert.equal(await page.evaluate(() => window.scrollY), 0)
    assert.equal(await other.page.evaluate(() => window.hits.length), 0)
    await session.acquireControl()
    await session.observe({ surfaceId: "main" })
    assert.equal(page.isClosed(), false)
  } finally {
    await Promise.all(sessions.map((s) => s.close()))
    await browser.close()
    await rm(dir, { recursive: true, force: true })
  }
})
