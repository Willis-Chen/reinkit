import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { pullDirectory, pullFile, pushFile, pushUrl } from "@reinkit/host"

const data = Buffer.alloc(512 * 1024 + 2, 13)
const size = data.length
const sha256 = createHash("sha256").update(data).digest("hex")
const info = { transferId: "t1", size, path: "fixture", offset: 0 }

test("upload resumes only when path, digest and committed progress match", async () => {
  const seen = []
  const invoke = async (name, p) => {
    if (name === "files.status") return { ...info, offset: 10, expected: sha256, kind: "push" }
    if (name === "files.push.chunk") {
      const chunk = Buffer.from(p.data, "base64")
      assert.equal(p.offset, 10 + seen.reduce((s, r) => s + r.length, 0))
      assert(chunk.length <= 128 * 1024)
      seen.push(chunk)
      return { ...info, offset: p.offset + chunk.length }
    }
    if (name === "files.push.commit") return { ...info, sha256, state: "committed" }
    assert.fail(name)
  }
  await assert.rejects(pushFile(invoke, "wrong", data, { resumeId: "t1" }), /mismatch/)
  await pushFile(invoke, info.path, data, { resumeId: "t1" })
  assert(Buffer.concat(seen).equals(data.subarray(10)))
})

test("download resumes at the local partial file length, verifies hashes and never overwrites", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "reinkit-pull-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const to = join(dir, "saved")
  const calls = []
  const invoke = async (name, p) => {
    if (name === "files.status" || name === "files.pull.open") return { ...info, kind: "pull" }
    if (name === "files.pull.chunk") {
      calls.push(p.offset)
      const chunk = data.subarray(p.offset, p.offset + p.length)
      return { ...info, offset: p.offset + chunk.length, data: chunk.toString("base64") }
    }
    if (name === "files.hash") return { size, sha256 }
    return {}
  }
  await writeFile(`${to}.reinkit-t1.part`, data.subarray(0, 777))
  await pullFile(invoke, info.path, { to, resumeId: "t1" })
  assert.equal(calls[0], 777)
  assert((await readFile(to)).equals(data))
  await writeFile(to, "kept")
  await assert.rejects(pullFile(invoke, info.path, { to }), { code: "EEXIST" })
  assert.equal(await readFile(to, "utf8"), "kept")
  await assert.rejects(
    pullFile(
      async (name, p) => (name === "files.hash" ? { size, sha256: "wrong" } : invoke(name, p)),
      info.path,
    ),
    /integrity/,
  )
})

test("aborting URL transfer cancels staging without committing", async () => {
  const signal = new AbortController()
  const operations = []
  await assert.rejects(
    pushUrl(
      async (name) => {
        operations.push(name)
        signal.abort()
        return { ...info, state: "active" }
      },
      "file",
      "https://example.invalid/never-requested",
      { size, sha256 },
      { signal: signal.signal },
    ),
    { name: "AbortError" },
  )
  assert.deepEqual(operations, ["files.push.url", "files.cancel"])
})

test("reject hostile directory entries from the device", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "reinkit-directory-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await assert.rejects(
    pullDirectory(
      async () => ({ entries: [{ name: "../escape", directory: false }] }),
      "remote",
      join(dir, "out"),
    ),
    /Unsafe/,
  )
})
