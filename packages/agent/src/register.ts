import { execFile } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"
import { promisify } from "node:util"

const home = homedir()
const versions = join(home, ".nvm/versions/node")
const search = [
  ...(process.env.PATH ?? "").split(delimiter).filter((p) => p.startsWith("/")),
  join(home, ".local/bin"),
  join(home, ".volta/bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  ...(existsSync(versions)
    ? readdirSync(versions)
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
        .map((v) => join(versions, v, "bin"))
    : []),
]
const name = "reinkit-monitor"
const command = [process.execPath, join(import.meta.dirname, "relay.js")]
const run = promisify(execFile)
async function register(cli: "codex" | "claude") {
  const bin = search.find((dir) => existsSync(join(dir, cli)))
  if (!bin) return "未找到命令行工具"
  const invoke = (...args: string[]) =>
    run(join(bin, cli), ["mcp", ...args], {
      cwd: home,
      timeout: 15000,
      maxBuffer: 256 * 1024,
      env: { ...process.env, PATH: [bin, ...search].join(delimiter) },
    })
  try {
    if (cli === "codex") {
      // Codex add replaces same-name entries. Fail closed on all but an explicit miss.
      try {
        await invoke("get", name, "--json")
        return "同名配置已存在，已保留"
      } catch (e) {
        if (
          !(e instanceof Error && "stderr" in e && String(e.stderr).includes("No MCP server named"))
        )
          throw e
      }
      await invoke("add", name, "--", ...command)
    } else {
      // Claude refuses duplicate names in user scope. 'get' would launch the existing command.
      await invoke("add", "--scope", "user", "--transport", "stdio", name, "--", ...command)
    }
    return "已添加，重启客户端后生效"
  } catch (e) {
    if (
      cli === "claude" &&
      e instanceof Error &&
      "stderr" in e &&
      String(e.stderr).includes(`MCP server ${name} already exists in user config`)
    )
      return "同名配置已存在，已保留"
    return "添加失败，请检查同名配置和 CLI 版本"
  }
}

for (const client of new Set(process.argv.slice(2))) {
  if (client === "codex" || client === "claude")
    process.stdout.write(`${client} · ${await register(client)}\n`)
}
