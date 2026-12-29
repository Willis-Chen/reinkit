import { execFileSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"

const distribution = process.argv.includes("--distribution")
const version = JSON.parse(
  readFileSync(new URL("../../cli/package.json", import.meta.url), "utf8"),
).version
const smoke = process.argv.includes("--smoke")
const root = import.meta.dirname
const service = resolve(root, "../service")
const build = join(root, "build")
const app = join(build, smoke ? "Smoke.app" : "ReinKit Monitor.app")
const contents = join(app, "Contents")
const resources = join(contents, "Resources")
const bin = join(contents, "MacOS")
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: root, stdio: "inherit" })

mkdirSync(build, { recursive: true })
const sources = readdirSync(join(root, "Sources"))
  .filter((name) => name.endsWith(".swift"))
  .map((name) => join("Sources", name))
run(
  "xcrun",
  "swiftc",
  "-warnings-as-errors",
  "-target",
  `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx14.4`,
  "-O",
  ...sources,
  ...(smoke ? ["-D", "SMOKE", "Tests/Smoke.swift"] : []),
  "-o",
  join(build, "Monitor"),
)
rmSync(app, { recursive: true, force: true })
mkdirSync(bin, { recursive: true })
mkdirSync(resources, { recursive: true })
cpSync(join(build, "Monitor"), join(bin, "Monitor"))
cpSync(process.execPath, join(bin, "node"))
const plist = join(contents, "Info.plist")
cpSync(join(root, "Info.plist"), plist)
run("plutil", "-replace", "CFBundleShortVersionString", "-string", version, plist)
run("plutil", "-replace", "CFBundleVersion", "-string", version, plist)
if (smoke) {
  cpSync(resolve(root, "../../../tools/monitor-memory.mjs"), join(resources, "monitor-memory.mjs"))
  run("plutil", "-replace", "CFBundleIdentifier", "-string", "dev.reinkit.monitor.smoke", plist)
  run("plutil", "-replace", "CFBundleName", "-string", "ReinKit Monitor Smoke", plist)
}
cpSync(join(service, "dist"), join(resources, "service"), {
  recursive: true,
  filter: (file) => !/\.(ts|tsbuildinfo)$/.test(file),
})
writeFileSync(join(resources, "service/package.json"), JSON.stringify({ type: "module" }))

if (distribution) {
  // Reuse the exact offline package, including both APKs and the public CLI.
  // Node resolves the service's SDK from this same node_modules tree.
  run(
    "tar",
    "-xzf",
    join(process.env.REINKIT_PACK_DIR, `reinkit-${version}.tgz`),
    "-C",
    resources,
    "--strip-components",
    "1",
  )
  cpSync(join(root, "reinkit"), join(resources, "reinkit"))
} else {
  // Bundle the SDK's locked runtime dependency tree; no workspace symlinks or SDK sources.
  const installed = new Set()
  function bundle(name) {
    if (installed.has(name)) return
    installed.add(name)
    const source = resolve(root, "../../../node_modules", name)
    const target = join(resources, "node_modules", name)
    const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"))
    if (name.startsWith("@reinkit/")) {
      cpSync(join(source, "dist"), join(target, "dist"), {
        recursive: true,
        filter: (file) => !/\.(ts|tsbuildinfo)$/.test(file),
      })
      cpSync(join(source, "package.json"), join(target, "package.json"))
    } else {
      cpSync(source, target, { recursive: true })
    }
    for (const dep of Object.keys(manifest.dependencies ?? {})) bundle(dep)
  }
  for (const name of Object.keys(
    JSON.parse(readFileSync(join(service, "package.json"), "utf8")).dependencies,
  ))
    bundle(name)

  bundle("@reinkit/agent")
  // The SDK loads the optional driver when the operator creates a Web target.
  bundle("playwright-core")

  // Ship the simulator entrypoint and build inputs, never DerivedData or user settings.
  const ios = resolve(root, "../../../ios")
  const runtime = JSON.parse(readFileSync(join(ios, "package.json"), "utf8"))
  for (const file of ["package.json", ...runtime.files])
    cpSync(join(ios, file), join(resources, "ios", file), { recursive: true })
  for (const dep of Object.keys(runtime.dependencies)) bundle(dep)

  for (const module of ["shell", "companion"]) {
    const apk = resolve(
      root,
      `../../../android/${module}/build/outputs/apk/debug/${module}-debug.apk`,
    )
    if (existsSync(apk)) cpSync(apk, join(resources, "android", `${module}.apk`))
  }
}

const icons = join(build, "ReinKit.iconset")
mkdirSync(icons, { recursive: true })
for (const size of [16, 32, 128, 256, 512]) {
  for (const scale of [1, 2]) {
    const px = String(size * scale)
    const filename = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`
    execFileSync("sips", [
      "-z",
      px,
      px,
      resolve(root, "../../../assets/reinkit.png"),
      "--out",
      join(icons, filename),
    ])
  }
}
run("iconutil", "-c", "icns", icons, "-o", join(resources, "ReinKit.icns"))
run("codesign", "--force", "--sign", "-", app)
run("codesign", "--verify", "--deep", "--strict", app)
console.log(app)
