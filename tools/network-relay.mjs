import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"

const url =
  "https://github.com/Genymobile/gnirehtet/releases/download/v2.5.1/gnirehtet-java-v2.5.1.zip"
const archive = execFileSync("curl", [
  "--proto",
  "=https",
  "--proto-redir",
  "=https",
  "-fsSL",
  "--max-time",
  "60",
  url,
])
if (
  createHash("sha256").update(archive).digest("hex") !==
  "816748078fa6a304600a294a13338a06ac778bcc0e57b62d88328c7968ad2d3a"
)
  throw new Error("Unexpected gnirehtet release")
await mkdir(".cache/network", { recursive: true })
await writeFile(".cache/network/relay.zip", archive)
const jar = execFileSync("unzip", ["-p", ".cache/network/relay.zip", "*/gnirehtet.jar"])
if (
  createHash("sha256").update(jar).digest("hex") !==
  "4a59a5dad69f08c0a86e0273a83a0a25fe2f8bd0a3f625887ee98ef46b9aafb8"
)
  throw new Error("Unexpected relay digest")
await writeFile(".cache/network/relay.jar", jar)
console.log("Verified gnirehtet-java v2.5.1 relay is ready under .cache/network")
