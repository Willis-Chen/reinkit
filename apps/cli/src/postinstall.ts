import { realpathSync } from "node:fs"
import { join } from "node:path"
import { installMonitor } from "./monitor.js"

const env = process.env
// Only the top-level global package may install a desktop app. Never do so from npx,
// a dependency, a local workspace, CI, or a non-macOS host.
if (
  process.platform === "darwin" &&
  env.npm_config_global === "true" &&
  env.npm_config_prefix &&
  !env.CI &&
  env.REINKIT_SKIP_MONITOR !== "1"
) {
  try {
    const expected = join(env.npm_config_prefix, "lib", "node_modules", "reinkit")
    if (realpathSync(expected) === realpathSync(join(import.meta.dirname, "..")))
      await installMonitor()
  } catch (error) {
    console.error("Monitor setup skipped. Retry with reinkit monitor.", (error as Error).message)
  }
}
