import assert from "node:assert/strict"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { startReverseTether } from "@reinkit/host"

test("reverse tether rejects invalid DNS before starting or touching the device", async () => {
  await assert.rejects(
    startReverseTether({}, {}, {}, { relayJar: "not-opened.jar", dns: "8.8.8.8:53" }),
    /Expected IPv4/,
  )
})
test("reverse tether rejects unpinned relay before starting or touching the device", async () => {
  await assert.rejects(
    startReverseTether({}, {}, {}, { relayJar: fileURLToPath(import.meta.url) }),
    /Expected gnirehtet-java/,
  )
})
