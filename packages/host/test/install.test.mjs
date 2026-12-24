import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { installApk, installHap, installIOSApp } from "@reinkit/host"

async function fixture(t, name) {
  const dir = await mkdtemp(join(tmpdir(), "reinkit-install-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, name)
  await writeFile(path, "sample")
  return { path, dir }
}

test("APK upload, scoped install and cleanup use one session even on a lost receipt", async (t) => {
  const { path } = await fixture(t, "test.apk")
  for (const fail of [false, true]) {
    const calls = []
    let file
    const binding = { runtimeId: "runtime", sessionId: "session" }
    const session = {
      binding,
      async acquireControl() {
        this.controlEpoch = 9
        calls.push("acquire")
      },
      async releaseControl() {
        calls.push("release")
      },
      async invoke(operation, params) {
        calls.push(operation)
        const transfer = { transferId: "upload", size: 6 }
        switch (operation) {
          case "files.push.open":
            file = params
            assert.match(file.path, /^monitor-[a-f0-9-]+\.apk$/)
            return { ...transfer, offset: 0 }
          case "files.push.chunk":
            assert.equal(Buffer.from(params.data, "base64").toString(), "sample")
            return { ...transfer, offset: 6 }
          case "files.push.commit":
            return { state: "committed", sha256: file.sha256, size: 6 }
          case "files.delete":
            assert.equal(params.path, file.path)
            return {}
          default:
            assert.fail(operation)
        }
      },
      client: {
        async request(method, request) {
          assert.equal(method, "android.invoke")
          calls.push(request.operation)
          assert.deepEqual(request, {
            ...binding,
            operation: "app.install",
            controlEpoch: 9,
            params: { path: file.path, package: "dev.example", replace: fail, testOnly: false },
          })
          if (fail) throw new Error("lost receipt")
          return { package: "dev.example" }
        },
      },
    }
    const result = installApk(session, path, { package: "dev.example", replace: fail })
    if (fail) await assert.rejects(result, /lost receipt/)
    else assert.equal((await result).package, "dev.example")
    assert.deepEqual(calls, [
      "acquire",
      "files.push.open",
      "files.push.chunk",
      "files.push.commit",
      "app.install",
      "files.delete",
      "release",
    ])
  }
})

test("HAP installation keeps the HDC server and target explicit and checks the install result", async (t) => {
  const { path, dir } = await fixture(t, "demo app.hap")
  const tool = join(dir, "hdc")
  const old = process.env.HDC_PATH
  t.after(() => {
    if (old === undefined) delete process.env.HDC_PATH
    else process.env.HDC_PATH = old
  })
  process.env.HDC_PATH = tool
  await writeFile(
    tool,
    `#!/bin/sh
printf '%s\\n' "$@" > "$0.args"
echo "[Info]App install path:\${7:-$6} msg:install bundle successfully. "
echo "AppMod finish"
`,
    { mode: 0o700 },
  )
  // A 534 MiB HAP took 132 s over remote HDC. Check the deadline without sleeping.
  const timer = t.mock.method(AbortSignal, "timeout")
  await installHap("hdc://host:8710/key", path, true)
  assert.deepEqual(timer.mock.calls[0]?.arguments, [300_000])
  const args = async () => (await readFile(`${tool}.args`, "utf8")).trimEnd().split("\n")
  assert.deepEqual(await args(), ["-s", "host:8710", "-t", "key", "install", "-r", path])
  await installHap("hdcd://192.0.2.1:39002", path)
  assert.deepEqual(await args(), ["-s", "127.0.0.1:8710", "-t", "192.0.2.1:39002", "install", path])
  timer.mock.mockImplementationOnce(() => AbortSignal.abort())
  await assert.rejects(installHap("hdc://host:8710/key", path), /HDC_INSTALL_UNCONFIRMED/)
  timer.mock.restore()
  await writeFile(tool, "#!/bin/sh\necho '[Fail] permission denied'\n")
  await assert.rejects(installHap("hdc://host:8710/key", path), /UNCONFIRMED/)
  const rejection =
    "msg:error: failed to install bundle. code:9568257 error: fail to verify pkcs7 file."
  for (const exit of [0, 1]) {
    await writeFile(
      tool,
      `#!/bin/sh\necho "[Info]App install path:$6 ${rejection}"\necho "AppMod finish"\nexit ${exit}\n`,
    )
    await assert.rejects(installHap("hdc://host:8710/key", path), {
      message: "HDC_SIGNATURE_REJECTED",
    })
  }
})

test(
  "macOS adds local HDC locations only to the installer search path",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { path, dir } = await fixture(t, "example.hap")
    const old = process.env
    t.after(() => {
      process.env = old
    })
    process.env = { ...old, PATH: dir, HDC_PATH: "hdc" }
    await writeFile(
      join(dir, "hdc"),
      `#!/bin/sh
printf '%s' "$PATH" > "$0.path"
echo "msg:install bundle successfully."
`,
      { mode: 0o700 },
    )
    await installHap("hdc://host:8710/key", path)
    assert.equal(
      await readFile(join(dir, "hdc.path"), "utf8"),
      `${dir}:/usr/local/bin:/opt/homebrew/bin`,
    )
    assert.equal(process.env.PATH, dir)
  },
)

test("installation rejects ambiguous targets and mismatched package types before dispatch", async (t) => {
  const { path } = await fixture(t, "demo.ipa")
  await assert.rejects(installIOSApp("booted", path), /INVALID_TARGET/)
  await assert.rejects(
    installIOSApp("ios:11111111-1111-1111-1111-111111111111", path),
    /INVALID_PACKAGE/,
  )
  await assert.rejects(installHap("hdc://host:8710", path), /explicit HDC target/)
  await assert.rejects(installApk({}, path), /INVALID_PACKAGE/)
})
