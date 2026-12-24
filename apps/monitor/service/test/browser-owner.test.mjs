import assert from "node:assert/strict"
import test from "node:test"
import { BrowserOwner, creationError } from "../dist/browser-owner.js"

const request = {
  type: "webCreate",
  url: "http://localhost",
  engine: "chromium",
  origins: [],
  width: 1280,
  height: 720,
  headed: false,
  takeover: false,
  text: false,
}

test("Web creation rejects unsafe sources and invalid options before launch", async () => {
  const owner = new BrowserOwner()
  for (const [options, message] of [
    [{ url: "file:///example" }, "INVALID_URL"],
    [{ url: "https://user@example.invalid" }, "INVALID_URL"],
    [{ origins: ["https://example.invalid/path"] }, "INVALID_ORIGIN"],
    [{ width: 1 }, "INVALID_VIEWPORT"],
    [{ height: 8193 }, "INVALID_VIEWPORT"],
    [{ width: 12.5 }, "INVALID_VIEWPORT"],
    [{ engine: "unknown" }, "INVALID_OPTIONS"],
    [{ mode: "unknown" }, "INVALID_OPTIONS"],
    [{ mode: "public", origins: ["http://localhost:3000"] }, "INVALID_OPTIONS"],
    [{ takeover: "false" }, "INVALID_OPTIONS"],
  ]) {
    await assert.rejects(owner.create({ ...request, ...options }), { message })
  }
  assert.doesNotMatch(creationError(new Error("private driver details")), /private/)
  assert.match(creationError(new Error("ORIGIN_DENIED")), /访问范围/)
  assert.match(creationError(new Error("BROWSER_LOAD_TIMEOUT")), /超时/)
  await owner.close()
})

test("Web ownership excludes shared targets and concurrent or late creation", async () => {
  const owner = new BrowserOwner()
  await assert.rejects(owner.destroy("web:external"), /NOT_OWNED/)
  const pending = owner.create({ ...request, width: 0 })
  assert.throws(() => owner.create(request), /BUSY/)
  await assert.rejects(pending, /INVALID_VIEWPORT/)
  await owner.close()
  assert.throws(() => owner.create(request), /BUSY/)
})
