import { createConnection } from "node:net"
import { endpoint } from "./local.js"

// An agent can start this stdio relay, but cannot start the desktop service or grant devices.
try {
  const socket = createConnection(endpoint())
  socket.on("error", () => {
    process.stderr.write("Start the MCP service in ReinKit Monitor first.\n")
    process.exitCode = 1
  })
  socket.on("close", () => process.stdin.destroy())
  process.stdin.on("error", () => socket.destroy())
  process.stdout.on("error", () => socket.destroy())
  process.stdin.pipe(socket).pipe(process.stdout)
} catch {
  process.stderr.write("ReinKit Monitor MCP is unavailable.\n")
  process.exitCode = 1
}
