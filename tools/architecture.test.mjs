import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import test from "node:test"
import ts from "typescript"

const rootDir = resolve(import.meta.dirname, "..")
const packages = join(rootDir, "packages")
const monitor = "apps/monitor/service"
const cli = "apps/cli"
const workspace = (name) =>
  name === monitor || name === cli || name === "ios" ? join(rootDir, name) : join(packages, name)
const allowed = {
  protocol: ["zod"],
  host: ["@reinkit/protocol"],
  agent: ["@reinkit/host"],
  ios: ["@reinkit/protocol", "ws"],
  [monitor]: ["@reinkit/host"],
  [cli]: ["@reinkit/agent", "@reinkit/host", "@reinkit/ios"],
}

function checkImports(name, file, source) {
  const root = join(workspace(name), "src")
  for (const { fileName: specifier } of ts.preProcessFile(source, true, true).importedFiles) {
    if (/^playwright(?:-core)?(\/|$)/.test(specifier)) {
      assert.ok(
        name === "host" &&
          relative(root, file).startsWith("browser/") &&
          specifier === "playwright-core",
        `${file} cannot import ${specifier}`,
      )
    } else if (specifier.startsWith(".")) {
      const path = relative(root, resolve(dirname(file), specifier))
      assert.ok(!path.startsWith(".."), `${file} escapes its package via ${specifier}`)
      if (name === "host" && /^(hdc|harmony)\//.test(relative(root, file))) {
        assert.ok(!/^(adb\/|android-adb\.)/.test(path), "HDC must not depend on ADB")
      }
    } else if (
      specifier.startsWith("@reinkit/") ||
      name === "protocol" ||
      (name === "ios" && !specifier.startsWith("node:")) ||
      /^(?:appium|@appium)(?:[-/]|$)/.test(specifier) ||
      (name === monitor && !["node:readline", "node:timers/promises"].includes(specifier))
    ) {
      assert.ok(
        allowed[name].includes(specifier) ||
          (name === cli && specifier === "@reinkit/agent/server"),
        `${file} cannot import ${specifier}`,
      )
    }
  }
}

test("workspace boundaries are declared and enforced", () => {
  const dirs = readdirSync(packages, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  assert.deepEqual(
    dirs.map((entry) => entry.name).sort(),
    Object.keys(allowed)
      .filter((name) => name !== monitor && name !== cli && name !== "ios")
      .sort(),
  )
  const rootManifest = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"))
  assert.deepEqual(rootManifest.workspaces, ["packages/*", cli, monitor, "ios"])
  for (const name of Object.keys(allowed)) {
    const dir = workspace(name)
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
    const imports = Object.keys(manifest.dependencies ?? {}).filter(
      (dep) =>
        name === "protocol" ||
        name === "ios" ||
        name === monitor ||
        dep.startsWith("@reinkit/") ||
        dep.startsWith("appium") ||
        dep.startsWith("@appium/"),
    )
    assert.deepEqual(imports.sort(), [...allowed[name]].sort())
    const root = join(dir, "src")
    for (const path of readdirSync(root, { recursive: true })) {
      if (!/\.(ts|mjs)$/.test(path)) continue
      const file = join(root, path)
      checkImports(name, file, readFileSync(file, "utf8"))
    }
  }
})

test("browser driver stays in the optional Host provider and the entry uses public SDKs", () => {
  for (const file of ["web/mcp.mjs", "web/demo.mjs"]) {
    const entry = readFileSync(join(rootDir, file), "utf8")
    for (const { fileName } of ts.preProcessFile(entry, true, true).importedFiles) {
      assert.ok(
        fileName.startsWith("node:") ||
          fileName === "@reinkit/host" ||
          fileName === "@reinkit/agent",
        fileName,
      )
    }
  }
  const host = JSON.parse(readFileSync(join(packages, "host/package.json"), "utf8"))
  assert.equal(host.peerDependenciesMeta["playwright-core"].optional, true)
  assert.equal(host.dependencies["playwright-core"], undefined)
})

test("Harmony deployment stays outside Monitor and uses the public SDK", () => {
  const cli = readFileSync(join(rootDir, "harmony/cli.mjs"), "utf8")
  for (const { fileName } of ts.preProcessFile(cli, true, true).importedFiles) {
    assert.ok(fileName.startsWith("node:") || fileName === "@reinkit/host", fileName)
  }
  assert.throws(
    () => checkImports("host", join(packages, "host/src/hdc/bad.ts"), 'import "../adb/server.js"'),
    /must not depend/,
  )
})

test("reject reverse dependencies, private imports and platform code in protocol", () => {
  for (const [name, source] of [
    ["protocol", 'import type { Device } from "@reinkit/host"'],
    ["protocol", 'import "node:net"'],
    ["agent", 'import("playwright-core")'],
    ["host", 'import "playwright-core"'],
    [cli, 'import "@reinkit/agent/dist/server.js"'],
    [cli, 'import "@reinkit/protocol"'],
    [monitor, 'import "playwright"'],
    [monitor, 'import "node:child_process"'],
    [monitor, 'import "@reinkit/protocol"'],
    [monitor, 'import "ws"'],
    ["host", 'export * from "@reinkit/agent"'],
    ["host", 'import "appium-xcuitest-driver"'],
    ["ios", 'import "@reinkit/host"'],
    ["ios", 'import "appium-xcuitest-driver"'],
    ["ios", 'import "appium/support.js"'],
    ["agent", 'import("@reinkit/host/src/internal")'],
    ["agent", 'import "../../protocol/src/index.js"'],
  ]) {
    assert.throws(
      () => checkImports(name, join(packages, name, "src/index.ts"), source),
      /cannot import|escapes/,
    )
  }
})
