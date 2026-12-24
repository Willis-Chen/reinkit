import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { AndroidApplications, pushFile } from "@reinkit/host"
import { fixture } from "./application-fixture.mjs"
import { deviceTest } from "./device-test.mjs"

// A disposable package prevents a regression run from clearing or replacing a user's app.
const pkg = `dev.reinkit.fixture${randomUUID().replaceAll("-", "")}`
const permission = "android.permission.RECORD_AUDIO"
const apk = fixture(pkg, permission)
await deviceTest(
  process.argv[2],
  ["control", "app.manage", "files"],
  async ({ client, binding, acquire, invoke, events, open, request, shell }) => {
    assert.equal(shell("am get-current-user"), "0")
    const denied = await open([])
    await assert.rejects(
      denied.invoke("app.current"),
      (e) => e.detail?.data?.code === "PERMISSION_DENIED",
    )
    await denied.request("session.close")
    const before = new AndroidApplications(client, binding)
    await assert.rejects(before.launch(pkg), /CONTROL_REQUIRED/)
    await assert.rejects(
      invoke("app.monitor", { enabled: true }),
      (e) => e.detail?.data?.code === "CONTROL_LOST",
    )
    const apps = new AndroidApplications(client, binding, await acquire())
    await request("events.subscribe", { types: ["app.changed"] })
    const path = `${pkg}.apk`
    let installed = false
    await pushFile(invoke, path, apk)
    try {
      await assert.rejects(apps.install(pkg, `../${path}`, { testOnly: true }))
      await assert.rejects(apps.install(`${pkg}wrong`, path, { testOnly: true }))
      const app = await apps.install(pkg, path, { testOnly: true })
      installed = true
      assert.equal(app.package, pkg)
      assert.equal(app.versionCode, 1)
      assert.equal(app.label, "ReinKit test")
      const info = await apps.info(pkg)
      assert.equal(info.processName, pkg)
      assert.equal(info.minSdk, 26)
      assert.equal(shell(`pm path ${pkg}`), `package:${info.apkPath}`)
      assert.deepEqual(info.splitApkPaths, [])
      await assert.rejects(
        apps.install(pkg, path, { testOnly: true }),
        (e) => e.detail?.data?.code === "ALREADY_INSTALLED",
      )
      await apps.install(pkg, path, { replace: true, testOnly: true })
      assert.equal((await apps.info(pkg)).launcher, `${pkg}/.Demo`)
      assert(
        (await apps.list({ filter: "thirdParty", limit: 500 })).apps.some((a) => a.package === pkg),
      )
      assert(
        !(await apps.list({ filter: "system", limit: 10 })).apps.some((a) => a.package === pkg),
      )
      await assert.rejects(
        apps.grant(pkg, "android.permission.CAMERA"),
        (e) => e.detail?.data?.code === "PERMISSION_NOT_REQUESTED",
      )
      assert.equal((await apps.grant(pkg, permission)).granted, true)
      assert(
        (await apps.permissions(pkg)).permissions.some((p) => p.name === permission && p.granted),
      )
      assert.equal((await apps.revoke(pkg, permission)).granted, false)
      await request("session.renew")
      assert((await apps.monitor(true, pkg)).active)
      await apps.launch(pkg)
      await apps.wait(pkg, "foreground", { activity: ".Demo" })
      const result = () => shell(`run-as ${pkg} cat files/result`)
      assert.equal(result(), "launch")
      assert.equal((await apps.current()).package, pkg)
      const pid = (await apps.processes(pkg)).processes[0]?.pid
      assert(pid)
      await apps.restart(pkg)
      await apps.wait(pkg, "running")
      assert.notEqual((await apps.processes(pkg)).processes[0]?.pid, pid)
      const text = "中文 & spaces ; echo no-shell"
      await apps.start(pkg, ".Demo", { test: text })
      assert.equal(result(), text)
      const url = "reinkitfixture://launch?q=1&v=2"
      await apps.open(url, pkg)
      assert.equal(result(), url)
      await apps.share(pkg, { text })
      assert.equal(result(), text)
      await assert.rejects(apps.open("file:///etc/hosts", pkg))
      await assert.rejects(
        apps.share(pkg, { uri: "content://settings/secure", mimeType: "text/plain" }),
      )
      await apps.stop(pkg)
      await apps.wait(pkg, "stopped")
      await apps.wait(pkg, "background")
      await assert.rejects(
        apps.wait(pkg, "foreground", { timeoutMs: 0 }),
        (e) => e.detail?.data?.code === "WAIT_TIMEOUT",
      )
      assert.deepEqual((await apps.failures(pkg)).failures, [])
      assert(!(await apps.monitor(false)).active)
      const observed = events.filter((e) => e.type === "app.changed").map((e) => e.data)
      assert(observed.every((e) => e.package === pkg))
      assert(
        observed.some((e) => e.kind === "foreground"),
        JSON.stringify(observed),
      )
      await request("session.renew")
      await apps.clear(pkg)
      assert.equal(shell(`run-as ${pkg} ls files/result 2>/dev/null || echo cleared`), "cleared")
      await apps.uninstall(pkg)
      installed = false
      await assert.rejects(apps.info(pkg), (e) => e.detail?.data?.code === "APP_NOT_INSTALLED")
      console.log("Application management verified", process.argv[2], [
        ...new Set(observed.map((e) => e.kind)),
      ])
    } finally {
      try {
        if (installed) await apps.uninstall(pkg)
      } finally {
        await invoke("files.delete", { path })
      }
    }
  },
)
