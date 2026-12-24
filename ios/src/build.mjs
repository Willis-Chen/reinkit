import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { cp, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { iosDirectory } from "./storage.mjs"

const root = join(import.meta.dirname, "..")
const run = promisify(execFile)
const project = "ReinKit.xcodeproj"

async function build(cwd, output, signal) {
  await mkdir(output, { recursive: true })
  const frameworks = [
    "Foundation",
    "IOSurface",
    "CoreMedia",
    "CoreVideo",
    "VideoToolbox",
    "CoreGraphics",
  ]
  await run(
    "xcrun",
    [
      "clang",
      "-fobjc-arc",
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      ...frameworks.flatMap((name) => ["-framework", name]),
      "native/Display.m",
      "native/Encoder.m",
      "-o",
      join(output, "display"),
    ],
    { cwd, signal },
  )
  await run(
    "xcodebuild",
    [
      "-quiet",
      "-project",
      project,
      "-scheme",
      "ReinKit",
      "-destination",
      "generic/platform=iOS Simulator",
      "-derivedDataPath",
      join(output, "Derived"),
      "ARCHS=arm64",
      "build-for-testing",
    ],
    { cwd, signal },
  )
}

// Xcode can write workspace metadata next to a project. Build a private copy,
// then publish only relocatable products so the signed application stays intact.
export async function cachedBuild(version, signal) {
  const cache = await iosDirectory("cache/ios")
  const hash = createHash("sha256").update(version)
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
  const inputs = manifest.files.filter((file) => file !== "src")
  for (const file of [...inputs, "src/build.mjs"]) {
    hash.update(file).update(await readFile(join(root, file)))
  }
  const target = join(cache, hash.digest("hex"))
  if (existsSync(target)) return target
  const work = await mkdtemp(join(cache, "build-"))
  try {
    for (const file of inputs) await cp(join(root, file), join(work, file))
    const output = join(work, "out")
    await build(work, output, signal)
    const products = join(output, "Derived/Build/Products")
    await rename(join(output, "display"), join(products, "display"))
    try {
      await rename(products, target)
    } catch (error) {
      // A simultaneous first connection to another device may win the race.
      if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error
    }
    return target
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await build(root, join(root, "build"))
}
