import assert from "node:assert/strict"
import test from "node:test"
import { missingCapabilities } from "@reinkit/host"

test("only ready capabilities satisfy a required feature", () => {
  const current = {
    "display.stream": { state: "ready" },
    "audio.playback": { state: "needsConsent" },
    "input.text": { state: "unavailable" },
  }
  assert.deepEqual(
    missingCapabilities(current, ["display.stream", "audio.playback", "input.text", "ui.observe"]),
    ["audio.playback", "input.text", "ui.observe"],
  )
})
