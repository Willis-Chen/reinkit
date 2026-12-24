import { paths } from "./control.js"

// A runtime holds at most one unclaimed image per session. Callers supply the
// opaque IDs, clock and expiry timer. No bearer permission is embedded in a URL.
export class SnapshotSlot {
  private pending?: { data: Uint8Array; id: string; expires: number; token?: string }

  put(data: Uint8Array, id: string, now: number, budget = 8 * 1024 * 1024) {
    if (!data.length || data.length > Math.min(budget, 8 * 1024 * 1024))
      throw new Error("IMAGE_TOO_LARGE")
    this.pending = { data, id, expires: now + 5000 }
    return { blobId: id, mimeType: "image/png" }
  }

  clear(id?: string) {
    if (!id || this.pending?.id === id) delete this.pending
  }

  open(blobId: string, token: string, now: number) {
    const entry = this.pending
    if (!entry || entry.token || entry.id !== blobId || now >= entry.expires)
      throw new Error("BLOB_UNAVAILABLE")
    entry.token = token
    return {
      blobId,
      token,
      mimeType: "image/png",
      length: entry.data.length,
      expiresInMs: Math.ceil(entry.expires - now),
      transport: "ws" as const,
    }
  }

  take(path: string | undefined, authorization: string | undefined, now: number) {
    const entry = this.pending
    if (
      !entry?.token ||
      now >= entry.expires ||
      path !== paths.blobs + entry.id ||
      authorization !== `Bearer ${entry.token}`
    )
      return undefined
    this.clear()
    return entry.data
  }
}
