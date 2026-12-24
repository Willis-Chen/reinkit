import assert from "node:assert/strict"
import test from "node:test"
import { stopAndroidShell } from "@reinkit/host"

function transport(...responses) {
  const calls = []
  return {
    calls,
    async shell(command) {
      calls.push(command)
      assert.ok(responses.length, "unexpected shell command")
      return responses.shift()
    },
  }
}

const identity = "2000\nserial\n34\n0"
const running = `${identity}\n123`
const state = "123\ndev.reinkit.abc\nfixture"

test("stop validates the live instance and only cleans up after that process exits", async () => {
  const idle = transport(identity)
  await stopAndroidShell(idle)
  assert.equal(idle.calls.length, 1)
  const adb = transport(running, state, "stopped", "", "")
  await stopAndroidShell(adb)
  assert.match(adb.calls[2], /pidof reinkit\.shell.*dev\.reinkit\.abc.*kill -TERM 123/)
  assert.match(adb.calls[4], /head -1 .*state.*123.*rm /)
  assert.doesNotMatch(adb.calls.join(" "), /fixture/)
})

test("stop rejects root, invalid process ids and stale state without a signal or retry", async () => {
  for (const [info, file, message] of [
    ["0\nserial\n34\n0\n123", state, /Non-root/],
    [`${identity}\n0`, state, /INVALID_RUNTIME_PID/],
    [`${identity}\n123 124`, state, /INVALID_RUNTIME_PID/],
    [running, state.replace("123", "124"), /STALE_RUNTIME_STATE/],
    [running, "123\ndev.reinkit.invalid\nfixture", /STALE_RUNTIME_STATE/],
  ]) {
    const adb = transport(info, file)
    await assert.rejects(stopAndroidShell(adb), message)
    assert.doesNotMatch(adb.calls.join(" "), /kill|rm /)
  }
  const changed = transport(running, state, "")
  await assert.rejects(stopAndroidShell(changed), /RUNTIME_STOP_FAILED/)
  assert.equal(changed.calls.length, 3)
})
