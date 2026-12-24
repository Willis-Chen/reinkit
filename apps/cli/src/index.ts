import { fileURLToPath } from "node:url"

export * from "@reinkit/agent"
export * from "@reinkit/host"

/** Resolve resources relative to the installed distribution, independent of process.cwd(). */
export function runtimeAssets() {
  return {
    shellApk: new URL("../android/shell.apk", import.meta.url),
    companionApk: new URL("../android/companion.apk", import.meta.url),
    iosSimulator: fileURLToPath(import.meta.resolve("@reinkit/ios")),
  }
}
