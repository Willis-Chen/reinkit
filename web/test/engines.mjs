import assert from "node:assert/strict"
import test from "node:test"
import { BrowserDevice } from "@reinkit/host"
import { activate, extension, fixture, grants, node } from "./fixture.mjs"

for (const engine of ["firefox", "webkit"]) {
  test(`${engine} checks the final destination before a second redirect`, async (t) => {
    const { url } = await fixture(t)
    const blocked = await fixture(t)
    const redirect = (target) => `${url}/redirect?${encodeURIComponent(target)}`
    const device = new BrowserDevice("web", {
      url: redirect(redirect(blocked.url)),
      monitor: "watch",
      engine,
    })
    await assert.rejects(device.openSession(grants), /ORIGIN_DENIED/)
    await assert.rejects(device.openMonitorPreview(grants), /ORIGIN_DENIED/)
    assert.deepEqual(blocked.requests, [])
  })
  test(`${engine} managed browser: isolated page, input, click, screenshot and new tab`, async (t) => {
    const { url } = await fixture(t)
    const session = await new BrowserDevice("web", {
      url,
      engine,
      viewport: { width: 1440, height: 900 },
    }).openSession(grants)
    try {
      await session.acquireControl()
      const view = await session.observe({ surfaceId: "main", include: ["nodes", "image"] })
      assert.deepEqual([view.width, view.height], [1440, 900])
      const image = Buffer.from(await session.readBlob(view.image.blobId))
      assert.equal(image[0], 137)
      assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [1440, 900])
      const fill = await session.act({
        actionId: "fill",
        observationId: view.observationId,
        action: extension("browser.fill", { ref: node(view, "Name").ref, value: "typed" }),
      })
      assert.equal(fill.status, "dispatched")
      const form = await session.observe({ surfaceId: "main" })
      const size = node(form, "Size")
      const large = size.options.find((o) => o.label === "Large" && o.enabled)
      const selected = await session.act({
        actionId: "choose",
        observationId: form.observationId,
        action: extension("browser.selectOption", { ref: size.ref, optionRef: large.ref }),
      })
      assert.equal(selected.status, "dispatched")
      const current = await session.observe({ surfaceId: "main" })
      assert.equal(node(current, "Size").options.find((o) => o.selected).label, "Large")
      assert(!JSON.stringify(current).includes("typed"))
      const click = await session.act({
        actionId: "click",
        observationId: current.observationId,
        action: activate(current, "Confirm"),
      })
      assert.equal(click.status, "dispatched")
      const result = await session.observe({ surfaceId: "main" })
      assert(node(result, "Submitted 1"))
      const opened = await session.act({
        actionId: "new",
        observationId: result.observationId,
        action: extension("browser.newTab", { url: `${url}/second` }),
      })
      assert.equal(opened.status, "dispatched")
      const second = (await session.describe()).surfaces[1]
      assert(node(await session.observe({ surfaceId: second.surfaceId }), "Order B"))
    } finally {
      await session.close()
    }
  })
}
