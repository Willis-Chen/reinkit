import type { SessionEvent } from "@reinkit/protocol"
import WebSocket from "ws"
export interface ConnectionOptions {
  // ADB forwarded loopback port. The deployer owns authentication.
  port: number
  token: string
  timeoutMs?: number
  mediaOpenTimeoutMs?: number
  onEvent?: (event: SessionEvent) => void
}

export function socket(
  port: number,
  path: string,
  token: string,
  maxPayload: number,
  timeout: number,
) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || !/^[!-~]+$/.test(token))
    throw new Error("Invalid endpoint")
  return new WebSocket(`ws://127.0.0.1:${port}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    perMessageDeflate: false,
    handshakeTimeout: timeout,
    maxPayload,
  })
}
