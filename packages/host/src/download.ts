import { createHash } from "node:crypto"

// A release URL alone is not a trust anchor. Bound the response before accepting its digest.
export async function downloadVerified(url: string, bytes: number, sha256: string) {
  if (process.env.REINKIT_OFFLINE === "1") throw new Error("OFFLINE")
  const response = await fetch(url, { signal: AbortSignal.timeout(600000) })
  if (!response.ok || !response.body || !response.url.startsWith("https:"))
    throw new Error("DOWNLOAD_FAILED")
  const data = Buffer.allocUnsafe(bytes)
  let offset = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (offset + value.length > data.length) {
      await reader.cancel()
      throw new Error("SIZE_MISMATCH")
    }
    data.set(value, offset)
    offset += value.length
  }
  if (offset !== data.length || createHash("sha256").update(data).digest("hex") !== sha256)
    throw new Error("CHECKSUM_MISMATCH")
  return data
}
