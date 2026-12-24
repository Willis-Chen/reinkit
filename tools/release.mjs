import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
process.chdir(root)
const args = process.argv.slice(2)
const mode = args[0] ?? "--github"
assert(
  args.length <= 1 &&
    ["--dry-run", "--build-public", "--github", "--npm", "--private", "--publish"].includes(mode),
  "Usage: npm run build:release | npm run release [-- --npm | --build-public]",
)
assert.equal(process.platform, "darwin", "Release builds require a Mac")
const publish = mode === "--npm" || mode === "--publish"
// CI builds without credentials. Separate jobs upload these exact files.
const buildPublic = mode === "--build-public"
const upload = mode !== "--dry-run" && !buildPublic
const publishable = publish || buildPublic
const useDeveloperId = !!(process.env.REINKIT_MAC_IDENTITY || process.env.REINKIT_NOTARY_PROFILE)
const signingKeys = [
  "REINKIT_KEYSTORE",
  "REINKIT_KEY_ALIAS",
  "REINKIT_STORE_PASSWORD",
  "REINKIT_KEY_PASSWORD",
  "REINKIT_ANDROID_CODE",
]
// Once any external signing option is set, require the complete configuration.
const externalSigning = signingKeys.some((key) => process.env[key] !== undefined)
const source = "Willis-Chen/reinkit"
const repo = publish ? process.env.REINKIT_RELEASE_REPO || source : source
const registry = "--registry=https://registry.npmjs.org/"
const { version } = JSON.parse(readFileSync("apps/cli/package.json", "utf8"))
assert(/^\d+\.\d+\.\d+$/.test(version))
const tag = `v${version}`
const prefix = `ReinKit-Monitor-${version}-${process.arch}`
const app = resolve("apps/monitor/macos/build/ReinKit Monitor.app")
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: "inherit" })
const read = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8" }).trim()
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")
const head = read("git", "rev-parse", "HEAD")
function preflight() {
  assert.equal(
    read("git", "status", "--porcelain", "--", ".", ":(exclude)*.swp"),
    "",
    "Commit changes and clear untracked files before uploading",
  )
  assert(/^[\w.-]+\/[\w.-]+$/.test(repo))
  assert.equal(
    read("gh", "api", `repos/${source}/commits/main`, "--jq", ".sha"),
    head,
    "Push the exact source commit to main first",
  )
  const target = JSON.parse(
    read("gh", "repo", "view", repo, "--json", "visibility,viewerPermission"),
  )
  assert(["PRIVATE", "PUBLIC"].includes(target.visibility), "Unknown release repo visibility")
  if (mode === "--private") assert.equal(target.visibility, "PRIVATE")
  assert(
    ["ADMIN", "MAINTAIN", "WRITE"].includes(target.viewerPermission),
    "GitHub write access required",
  )
  if (publish || target.visibility === "PUBLIC") {
    for (const key of [
      ...(useDeveloperId ? ["REINKIT_MAC_IDENTITY", "REINKIT_NOTARY_PROFILE"] : []),
      ...(externalSigning ? signingKeys : []),
    ])
      assert(process.env[key], `Missing ${key}`)
    if (useDeveloperId)
      assert(process.env.REINKIT_MAC_IDENTITY.startsWith("Developer ID Application:"))
    if (externalSigning) assert(/^[1-9]\d*$/.test(process.env.REINKIT_ANDROID_CODE))
  }
  if (publish) {
    read("npm", "whoami", registry)
    const status = read(
      "curl",
      "--silent",
      "--show-error",
      "--output",
      "/dev/null",
      "--write-out",
      "%{http_code}",
      `https://registry.npmjs.org/reinkit/${version}`,
    )
    assert.equal(status, "404", "Check npm availability and version before publishing")
  }
  return target.visibility
}

function notarize(file) {
  run(
    "xcrun",
    "notarytool",
    "submit",
    file,
    "--keychain-profile",
    process.env.REINKIT_NOTARY_PROFILE,
    "--wait",
  )
}

function signApplication(directory) {
  const flags = [
    "--force",
    "--timestamp",
    "--options",
    "runtime",
    "--sign",
    process.env.REINKIT_MAC_IDENTITY,
  ]
  const entitlements = join(directory, "node.plist")
  writeFileSync(
    entitlements,
    '<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>',
  )
  run("codesign", ...flags, "--entitlements", entitlements, join(app, "Contents/MacOS/node"))
  run("codesign", ...flags, app)
  run("codesign", "--verify", "--strict", "--deep", app)
  const archive = join(directory, "notary.zip")
  run("ditto", "-c", "-k", "--keepParent", app, archive)
  notarize(archive)
  run("xcrun", "stapler", "staple", app)
  run("spctl", "--assess", "--type", "execute", app)
}

const visibility = upload ? preflight() : undefined
const production = publish || visibility === "PUBLIC"
const notarized = production && useDeveloperId
const releaseApks = production && externalSigning
// The archive address stays stable when a private release becomes public.
// Only enable automatic installation for an already public release.
const publicMonitor = buildPublic || visibility === "PUBLIC"
console.log(`ReinKit ${tag} · ${mode} · ${process.arch}`)
if (upload) console.log(`GitHub: ${repo} (${visibility}) · public npm: ${publish}`)
console.log(`Monitor: ${repo}/${tag} · global auto-install: ${publicMonitor}`)
console.log(
  releaseApks ? "Android: external signing" : "Android: ReinKit debug signing for lab use",
)
if (!releaseApks) process.env.ORG_GRADLE_PROJECT_reinkitVersion = version
run("make", "check")
const dist = resolve("dist")
const stage = mkdtempSync(join(dist, "release-build-"))
const assets = join(stage, "assets")
mkdirSync(assets)
const zip = join(assets, `${prefix}.zip`)
const dmg = join(assets, `${prefix}.dmg`)
const packageName = `reinkit-${version}.tgz`
const final = join(dist, `${tag}-${process.arch}-${mode.slice(2)}`)
try {
  process.env.REINKIT_PACK_DIR = stage
  const pack = [process.execPath, "tools/pack-npm.mjs", ...(releaseApks ? ["--release"] : [])]
  if (releaseApks) run("make", "release-android", `REINKIT_VERSION=${version}`)
  run(...pack)
  run(process.execPath, "apps/monitor/macos/build.mjs", "--distribution")
  if (notarized) signApplication(stage)
  run("ditto", "-c", "-k", "--keepParent", app, zip)
  const volume = join(stage, "image")
  mkdirSync(volume)
  run("ditto", app, join(volume, "ReinKit Monitor.app"))
  run("ln", "-s", "/Applications", join(volume, "Applications"))
  run(
    "hdiutil",
    "create",
    "-srcfolder",
    volume,
    "-volname",
    "ReinKit Monitor",
    "-format",
    "UDZO",
    dmg,
  )
  if (notarized) {
    run("codesign", "--timestamp", "--sign", process.env.REINKIT_MAC_IDENTITY, dmg)
    notarize(dmg)
    run("xcrun", "stapler", "staple", dmg)
  }
  run("hdiutil", "verify", dmg)
  writeFileSync(
    join(stage, "monitor.json"),
    JSON.stringify({
      arch: process.arch,
      bytes: statSync(zip).size,
      sha256: digest(zip),
      notarized,
      repo,
    }),
  )
  run(
    ...pack,
    "--monitor",
    ...(publicMonitor ? ["--auto-monitor"] : []),
    ...(publishable ? ["--publishable"] : []),
  )
  renameSync(join(stage, packageName), join(assets, packageName))
  run(
    process.execPath,
    "tools/release-test.mjs",
    assets,
    repo,
    publicMonitor ? "auto" : "manual",
    publishable ? "npm" : "local",
  )
  const preview = JSON.parse(
    read(
      "npm",
      "publish",
      join(assets, packageName),
      registry,
      "--dry-run",
      "--offline",
      "--ignore-scripts",
      "--json",
    ),
  )
  assert.equal((preview.reinkit ?? preview).id, `reinkit@${version}`)
  const names = [`${prefix}.zip`, `${prefix}.dmg`, packageName]
  writeFileSync(
    join(assets, "checksums.json"),
    `${JSON.stringify(
      Object.fromEntries(names.map((name) => [name, digest(join(assets, name))])),
      null,
      2,
    )}\n`,
  )
  rmSync(final, { recursive: true, force: true })
  renameSync(assets, final)
  console.log(`Verified assets: ${final}`)
  if (upload) {
    assert.equal(read("git", "rev-parse", "HEAD"), head)
    assert.equal(preflight(), visibility, "Release repo visibility changed during the build")
    run(
      "gh",
      "release",
      "create",
      tag,
      "--repo",
      repo,
      ...(repo === source ? ["--target", head] : []),
      "--title",
      `ReinKit ${tag}`,
      "--notes",
      [
        `ReinKit ${version} · macOS ${process.arch}`,
        notarized
          ? "Developer ID signed and notarized."
          : "本版使用本地临时签名，未经 Apple 公证。请核对来源与校验值，仅在确认信任时按照 [Apple 指引](https://support.apple.com/zh-cn/102445) 打开。",
        releaseApks
          ? "Android Release APKs"
          : "两份 Android APK 均使用 ReinKit 专用调试签名，仅供实验室使用。",
        "Monitor 请下载 DMG 安装，或将同版本 ZIP 交给 reinkit install monitor 安装。",
      ].join("\n\n"),
      ...[...names, "checksums.json"].map((name) => join(final, name)),
    )
    if (publicMonitor) {
      // Private releases are not expected to be anonymously accessible yet.
      const downloaded = join(stage, "download.zip")
      run(
        "curl",
        "--disable",
        "--fail",
        "--location",
        "--proto",
        "=https",
        "--retry",
        "3",
        "-o",
        downloaded,
        `https://github.com/${repo}/releases/download/${tag}/${prefix}.zip`,
      )
      assert.equal(digest(downloaded), digest(join(final, `${prefix}.zip`)))
    }
    if (publish) {
      run(
        "npm",
        "publish",
        join(final, packageName),
        registry,
        "--access",
        "public",
        "--ignore-scripts",
      )
    }
  } else console.log("Dry run complete. No uploads.")
} finally {
  rmSync(stage, { recursive: true, force: true })
}
