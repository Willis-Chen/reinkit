import assert from "node:assert/strict"
import { test } from "node:test"
import { AndroidApplications, AndroidDiagnostics } from "@reinkit/host"

const binding = { runtimeId: "runtime", sessionId: "session" }
const pkg = "org.example"

test("diagnostic metadata and app reads omit control, writes keep the exact epoch", async () => {
  const calls = []
  const client = {
    request: async (method, payload) => {
      assert.equal(method, "android.invoke")
      calls.push(payload)
      return {}
    },
  }
  const readOnly = new AndroidDiagnostics(client, binding)
  await readOnly.logs(pkg, { limit: 3 })
  await assert.rejects(
    readOnly.logs(pkg, { tag: "Marker", includeMessage: true }),
    /CONTROL_REQUIRED/,
  )
  await assert.rejects(readOnly.monitor(pkg), /CONTROL_REQUIRED/)
  const diagnostics = new AndroidDiagnostics(client, binding, 23)
  await diagnostics.monitor(pkg, { tag: "Marker", includeMessage: true })
  await diagnostics.stop()
  const apps = new AndroidApplications(client, binding, 23)
  await apps.current()
  await apps.install(pkg, "test.apk")
  assert.deepEqual(calls, [
    { ...binding, operation: "diagnostics.logs", params: { package: pkg, limit: 3 } },
    {
      ...binding,
      operation: "diagnostics.monitor",
      params: {
        package: pkg,
        tag: "Marker",
        includeMessage: true,
        includeLogs: true,
        enabled: true,
      },
      controlEpoch: 23,
    },
    { ...binding, operation: "diagnostics.monitor", params: { enabled: false }, controlEpoch: 23 },
    { ...binding, operation: "app.current", params: {} },
    {
      ...binding,
      operation: "app.install",
      params: { package: pkg, path: "test.apk" },
      controlEpoch: 23,
    },
  ])
})

test("lost authority does not trigger reacquire or replay", async () => {
  let count = 0
  const apps = new AndroidApplications(
    {
      request: async () => {
        count++
        throw new Error("CONTROL_LOST")
      },
    },
    binding,
    23,
  )
  await assert.rejects(apps.clear(pkg), /CONTROL_LOST/)
  assert.equal(count, 1)
})
