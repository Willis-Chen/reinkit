import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { hasWebEncoder, installWebEncoder } from "../ffmpeg.js"

const engines = ["chromium", "firefox", "webkit"] as const
type Engine = (typeof engines)[number]

// Use the driver's versioned, per-user cache, also respecting PLAYWRIGHT_BROWSERS_PATH.
export async function webDependencies() {
  const driver = await import("playwright-core")
  return {
    browsers: engines.map((engine) => ({
      engine,
      installed: existsSync(driver[engine].executablePath()),
    })),
    libx264: await hasWebEncoder(),
  }
}

export async function installEngine(engine: Engine, shellOnly = false) {
  if (!engines.includes(engine) || process.env.REINKIT_OFFLINE === "1")
    throw new Error("BROWSER_REQUIRED")
  const cli = fileURLToPath(new URL("cli.js", import.meta.resolve("playwright-core/package.json")))
  try {
    // stdout belongs to MCP or Monitor's binary protocol. Never inherit it.
    await promisify(execFile)(
      process.execPath,
      [cli, "install", engine, ...(shellOnly ? ["--only-shell"] : [])],
      {
        timeout: 600000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_GC: "1" },
      },
    )
  } catch (cause) {
    throw new Error("BROWSER_REQUIRED", { cause })
  }
}

export async function installWebDependencies(engine: Engine = "chromium") {
  if (process.env.REINKIT_OFFLINE === "1") {
    const { browsers } = await webDependencies()
    if (!browsers.some((b) => b.engine === engine && b.installed))
      throw new Error("BROWSER_REQUIRED")
  } else await installEngine(engine)
  await installWebEncoder()
}
