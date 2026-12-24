import assert from "node:assert/strict"
import test from "node:test"
import { BrowserDevice } from "@reinkit/host"
import { destination, publicPreview } from "../dist/browser/public.js"

test("public preview requires a Monitor-owned URL and excludes private destinations", async () => {
  const origin = "http://127.0.0.1:8000"
  const device = new BrowserDevice("web", { url: origin })
  await assert.rejects(device.openMonitorPreview({}), /MONITOR_REQUIRED/)
  const allows = publicPreview(origin)
  assert(allows(`${origin}/test`))
  assert(allows("https://cdn.example.org/asset"))
  for (const url of [
    "http://127.1",
    "http://0.0.0.0",
    "http://localhost.",
    "http://a.localhost",
    "http://10.2.0.4",
    "http://172.16.0.1",
    "http://192.168.0.1",
    "http://169.254.1.2",
    "http://[::1]",
    "https://[::ffff:127.0.0.1]",
    "http://[fd00::8]",
    "https://user@example.org",
    "file:///example",
    "http://printer.local",
  ])
    assert.equal(allows(url), false, url)
  const target = new URL("https://cdn.example.org")
  for (const ips of [[], ["127.0.0.1"], ["8.8.8.8", "fe80::1"], ["192.168.0.5"]]) {
    assert.equal(await destination(target, origin, async () => ips), undefined)
  }
  assert.equal(await destination(target, origin, async () => ["8.8.8.8"]), "8.8.8.8")
  assert.equal(await destination(new URL(origin), origin), "127.0.0.1")
})
