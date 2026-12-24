import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { loadavg } from "node:os"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { AdbTransport, AndroidDevice } from "@reinkit/host"
import { loopback, pattern } from "./loopback-video.mjs"
import { verifyMcp } from "./monitor-mcp.mjs"

const [, , countArg, durationArg, ...flags] = process.argv
const count = Number(countArg)
const seconds = Number(durationArg)
assert(Number.isInteger(count) && count >= 2 && count <= 20)
assert(Number.isInteger(seconds) && seconds >= 1 && seconds <= 7200)
assert(flags.length === 0 || (flags.length === 1 && flags[0] === "--default-heap"))
const home = mkdtempSync("/tmp/reinkit-loop-")
const targets = []
const command = promisify(execFile)
const run = async (cmd, ...args) =>
  (await command(cmd, args, { timeout: 5000, maxBuffer: 4 * 1024 * 1024 })).stdout

// Only this temporary executable is reachable as adb. It cannot pass commands
// through, invoke a server or accept a non-fixture serial.
function installStub() {
  mkdirSync(`${home}/platform-tools`)
  const script = `#!/bin/sh
set -eu
if [ "$*" = "devices -l" ]; then
${targets.map((t) => `  echo '${t.targetId} device model:Loopback'`).join("\n")}
  exit 0
fi
[ "$1" = "-s" ] || exit 1
target=$2
shift 2
case "$target" in
${targets.map((t) => `  ${t.targetId}) port=${t.port}; name=dev.reinkit.${t.runtimeId}; token=${t.token} ;;`).join("\n")}
  *) exit 1 ;;
esac
case "$*" in
  "shell id -u") echo 2000 ;;
  "shell pidof reinkit.shell") echo 123 ;;
  "exec-out cat /data/local/tmp/reinkit/state") printf '123\\n%s\\n%s\\n' "$name" "$token" ;;
  "forward tcp:0 localabstract:$name") echo "+$target" >> "${home}/links"; echo "$port" ;;
  "forward --remove tcp:$port") echo "-$target" >> "${home}/links" ;;
  *) exit 1 ;;
esac
`
  writeFileSync(`${home}/platform-tools/adb`, script, { mode: 0o700 })
  process.env.HOME = home
  process.env.ANDROID_HOME = home
  process.env.ANDROID_SDK_ROOT = home
}

async function drained() {
  for (let i = 0; i < 100; i++) {
    if (
      targets.every((t) => t.idle()) &&
      readFileSync(`${home}/links`, "utf8").trim().split("\n").length ===
        2 * targets.reduce((n, t) => n + t.state.opened, 0)
    )
      break
    await sleep(50)
  }
  assert(
    targets.every((t) => t.idle()),
    "open sessions or media",
  )
  const links = readFileSync(`${home}/links`, "utf8").trim().split("\n")
  for (const { state } of targets) {
    for (const sign of ["+", "-"])
      assert.equal(links.filter((l) => l === sign + state.targetId).length, state.opened)
    assert.equal(state.tracks, 0)
  }
}

async function all(promises) {
  const results = await Promise.allSettled(promises)
  for (const r of results) if (r.status === "rejected") throw r.reason
}

// Exercise the real SDK's bounded media queue without stalling AppKit itself.
async function slowReader() {
  const rows = []
  try {
    for (const { targetId } of targets) {
      const session = await new AndroidDevice(new AdbTransport(targetId)).openSession({
        permissions: ["display.stream"],
        required: ["display.stream"],
        frameObservations: false,
      })
      rows.push({ session, frames: 0, last: 0, gap: 0 })
    }
    await all(
      rows.map(async (row) => {
        row.track = await row.session.openMedia({
          capability: "display.stream",
          surfaceId: "main",
          options: { quality: "low", codec: "avc1" },
        })
        row.reader = (async () => {
          for await (const frame of row.track.frames) {
            const now = performance.now()
            if (row.last) row.gap = Math.max(row.gap, Math.round(now - row.last))
            else assert(frame.keyframe)
            row.frames++
            row.last = now
            if (row === rows[0] && row.frames === 3) await sleep(3000)
          }
        })().catch((e) => {
          row.error = e
        })
      }),
    )
    await sleep(4200)
    console.log("Slow consumer", JSON.stringify(rows.map(({ frames, gap }) => ({ frames, gap }))))
    assert(rows[0].gap >= 2900 && rows.every((row) => row.frames >= 55))
    assert(rows.slice(1).every((row) => row.gap <= 250))
  } finally {
    await all(
      rows.map(async (row) => {
        try {
          await row.track?.close()
          await row.reader
          if (row.error) throw row.error
        } finally {
          await row.session.close()
        }
      }),
    )
  }
  await drained()
}

async function processStats(pid) {
  const id = String(pid)
  const [ps, threads, files, report] = await Promise.all([
    run("ps", "-p", id, "-o", "rss=,%cpu="),
    run("ps", "-M", "-p", id),
    run("lsof", "-nP", "-a", "-p", id, "-Ff"),
    run("footprint", "-p", id, "--swapped", "-f", "bytes"),
  ])
  const [rssKiB, cpu] = ps.trim().split(/\s+/).map(Number)
  const bytes = Number(report.match(/bit\s+Footprint:\s+(\d+) B/)?.[1])
  assert(bytes > 0, "missing physical footprint")
  return {
    rssKiB,
    cpu,
    bytes,
    threads: threads.trim().split("\n").length - 1,
    fd: files.match(/^f\d+/gm)?.length,
  }
}

async function checkPressure() {
  const pressure = Number(await run("sysctl", "-n", "kern.memorystatus_vm_pressure_level"))
  assert(pressure === 1 && loadavg()[0] < 30, "host pressure or overload")
}

async function exercise() {
  const serials = targets.map((t) => t.targetId)
  const app = spawn(
    "apps/monitor/macos/build/Smoke.app/Contents/MacOS/Monitor",
    ["--wall", ...serials, "--host-probe", "--mcp", ...flags],
    {
      env: { ...process.env, HOME: home, REINKIT_WALL_SECONDS: String(seconds) },
      timeout: (seconds + 180) * 1000,
    },
  )
  const done = once(app, "close")
  let service
  let heap
  let contacts = 0
  let elapsed = 0
  let nextSample = 0
  let cycles = 0
  let pressureError
  const guard = setInterval(
    () =>
      checkPressure().catch((error) => {
        pressureError = error
        app.kill()
      }),
    5000,
  )
  createInterface({ input: app.stderr }).on("line", (line) => {
    console.log(line)
    if (line.startsWith("Service start ")) {
      const fields = line.split(" ")
      service = Number(fields[2])
      heap = fields[3]
    }
  })
  const sample = async (stage) => {
    assert(service)
    assert.equal(heap, flags.length ? "default" : "--max-semi-space-size=16")
    const [monitor, node, fixture] = await Promise.all([
      processStats(app.pid),
      processStats(service),
      processStats(process.pid),
    ])
    console.log("Host sample", JSON.stringify({ stage, elapsed, monitor, node, fixture }))
  }
  console.log("Host PIDs", process.pid, app.pid)
  try {
    for await (const line of createInterface({ input: app.stdout })) {
      console.log(line)
      if (line.startsWith("Wall contacts ")) assert.equal(Number(line.split(" ").at(-1)), contacts)
      if (line.startsWith("Wall sample ")) {
        const r = JSON.parse(line.slice("Wall sample ".length))
        assert.equal(r.fps.length, count)
        assert.equal(r.count, contacts + 10)
        assert(r.seconds > elapsed)
        contacts = r.count
        elapsed = r.seconds
        if (elapsed >= nextSample && elapsed < seconds) {
          await sample("live")
          nextSample += 30
        }
      }
      if (line === "MCP ready") {
        await verifyMcp(home, serials)
        app.stdin.write("verified\n")
      }
      if (line.startsWith("Host drained ")) {
        await drained()
        await sleep(900)
        await sample(`idle-${++cycles}`)
        app.stdin.write("released\n")
      }
    }
    const [code] = await done
    if (pressureError) throw pressureError
    await drained()
    assert.equal(code, 0)
    assert(elapsed >= seconds)
    assert.equal(cycles, 5)
    assert(!existsSync(`${home}/.reinkit/run/mcp.sock`))
    for (const [i, { state: s }] of targets.entries()) {
      console.log("Target", JSON.stringify(s))
      const solo = Array.from({ length: cycles }, (_, n) => n % count).filter((n) => n === i).length
      assert.equal(s.down, contacts + solo)
      assert.equal(s.up, s.down)
      assert(s.move >= contacts)
      assert.equal(s.activate, 1)
      assert.equal(s.opened, cycles + 2)
      assert.equal(s.waits, s.up + s.down + s.move + s.activate)
    }
    console.log("PASS loopback", count, contacts, elapsed, "seconds")
  } finally {
    clearInterval(guard)
    if (app.exitCode === null && !app.signalCode) {
      app.kill()
      await done
    }
  }
}

try {
  await checkPressure()
  const digest = createHash("sha256")
  let total = 0
  for (let i = 0; i < count; i++) {
    const frames = pattern(i)
    for (const frame of frames) {
      digest.update(frame.data)
      total += frame.data.length
    }
    targets.push(await loopback(i, frames))
  }
  console.log("AVC inputs", count, total, digest.digest("hex"))
  installStub()
  await slowReader()
  await checkPressure()
  await exercise()
} finally {
  await Promise.all(targets.map((t) => t.close()))
  rmSync(home, { recursive: true, force: true })
}
