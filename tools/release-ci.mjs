import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const repo = "Willis-Chen/reinkit"

export function versionOf(tag) {
  assert(/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag), "Expected vMAJOR.MINOR.PATCH")
  const version = tag.slice(1)
  assert(version.split(".").every((part) => Number.isSafeInteger(Number(part))))
  return version
}

export function files(version) {
  const monitor = `ReinKit-Monitor-${version}-arm64`
  return [`${monitor}.zip`, `${monitor}.dmg`, `reinkit-${version}.tgz`, "checksums.json"]
}

// A release created in the GitHub UI can also trigger a tag push. The workflow
// serializes both events. Preserve notes and never overwrite an uploaded asset.
export function releaseState(release, version) {
  if (!release) return "create"
  assert(!release.draft && !release.prerelease, "Refusing a draft or pre-release")
  const present = new Set(release.assets.map((asset) => asset.name))
  const expected = files(version)
  if (expected.every((name) => present.has(name))) return "complete"
  assert(
    !expected.some((name) => present.has(name)),
    "Partial release. Inspect existing files first.",
  )
  return "upload"
}

export function checkNext(version, metadata) {
  assert(!Object.hasOwn(metadata.versions, version), "Already published on npm")
  const current = versionOf(`v${metadata["dist-tags"].latest}`).split(".").map(Number)
  const next = version.split(".").map(Number)
  const i = current.findIndex((n, index) => n !== next[index])
  assert(i >= 0 && next[i] > current[i], "Version must advance npm latest")
}

async function github(path, optional = false) {
  const result = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    headers: { Authorization: `Bearer ${process.env.GH_TOKEN}` },
    signal: AbortSignal.timeout(30000),
  })
  if (optional && result.status === 404) return null
  assert(result.ok, `GitHub ${path}: HTTP ${result.status}`)
  return result.json()
}

async function run() {
  const { GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_OUTPUT, GITHUB_EVENT_NAME, GITHUB_REF, TAG } =
    process.env
  const version = versionOf(TAG)
  assert.equal(GITHUB_REPOSITORY, repo)
  const dryRun = GITHUB_EVENT_NAME === "workflow_dispatch"
  const command = process.argv[2]
  assert(["plan", "upload"].includes(command))
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), GITHUB_SHA)
  if (!dryRun) {
    assert(["push", "release"].includes(GITHUB_EVENT_NAME))
    assert.equal(GITHUB_REF, `refs/tags/${TAG}`)
    assert.equal((await github("")).private, false, "Public repository required")
    assert.equal((await github(`/commits/refs%2Ftags%2F${TAG}`)).sha, GITHUB_SHA, "Tag moved")
    assert.equal((await github("/commits/main")).sha, GITHUB_SHA, "Tag the current main commit")
  }
  const state = dryRun
    ? "preview"
    : releaseState(await github(`/releases/tags/${TAG}`, true), version)
  if (command === "plan") {
    if (state === "complete") {
      console.log(
        "Assets already published. For npm retries, rerun failed jobs on the original run.",
      )
      return
    }
    if (!dryRun) {
      const response = await fetch("https://registry.npmjs.org/reinkit", {
        signal: AbortSignal.timeout(30000),
      })
      assert(response.ok, `npm registry: HTTP ${response.status}`)
      checkNext(version, await response.json())
    }
    appendFileSync(GITHUB_OUTPUT, `version=${version}\n`)
    return
  }

  const dir = process.argv[3]
  const names = files(version)
  const checksum = (name) =>
    createHash("sha256")
      .update(readFileSync(join(dir, name)))
      .digest("hex")
  const manifest = JSON.parse(readFileSync(join(dir, "checksums.json"), "utf8"))
  for (const name of names.slice(0, 3)) assert.equal(checksum(name), manifest[name], name)
  if (dryRun) {
    console.log("Release artifacts verified. Manual runs never publish.")
    return
  }
  assert.notEqual(state, "complete", "Release already exists")
  const args =
    state === "create"
      ? [
          "create",
          TAG,
          "--verify-tag",
          "--title",
          `ReinKit ${TAG}`,
          "--notes",
          "macOS arm64 · Monitor 使用临时签名，未经 Apple 公证。Android APK 使用 ReinKit 调试签名，仅供实验室使用。安装说明见 docs/20-distribution.md。",
        ]
      : ["upload", TAG]
  execFileSync(
    "gh",
    ["release", ...args, "--repo", repo, ...names.map((name) => join(dir, name))],
    {
      stdio: "inherit",
    },
  )
  appendFileSync(GITHUB_OUTPUT, `zip=${manifest[names[0]]}\ntgz=${manifest[names[2]]}\n`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run()
