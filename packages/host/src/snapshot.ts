import type { Observation } from "@reinkit/protocol"
import { PNG } from "pngjs"
import type { DeviceSession } from "./index.js"
import type { UiNode } from "./ui.js"

type Region = { x: number; y: number; width: number; height: number }

export class SnapshotError extends Error {}

// A local provider can enforce a restricted region on the exact observation
// returned by its second read. Remote sessions default to full agreement.
export type BracketSnapshot = (
  before: string,
) => ((after: string) => boolean | { ref: string; excludedBounds: UiNode["bounds"] }) | undefined

// Refs are scoped to a single read. Compare content and structure, never opaque IDs.
function layout(view: Observation) {
  const parents = new Map(view.nodes?.map((n, i) => [n.ref, i]))
  return JSON.stringify(
    view.nodes?.map((n) => [
      parents.get(String(n.parent)),
      n.package,
      n.windowId,
      n.id,
      n.role,
      n.className,
      n.bounds,
      n.name,
      n.description,
      n.text,
      n.value,
      n.sensitive,
      n.visible,
      n.enabled,
      n.clickable,
      n.longClickable,
      n.scrollable,
      n.editable,
      n.acceptsText,
      n.focused,
      n.checked,
      n.selected,
    ]),
  )
}

const maxOutput = 2 * 1024 * 1024
const maxInputEdge = 16384

// Crop only complete pixels. Keep the actual footprint for image-space touches.
function projectImage(
  bytes: Uint8Array,
  view: Observation,
  maxEdge: number,
  region?: Region,
): { data: Buffer; width: number; height: number; region?: Region } {
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (
    png.length < 45 ||
    png.length > 8 * 1024 * 1024 ||
    png.readBigUInt64BE() !== 0x89504e470d0a1a0an ||
    png.readUInt32BE(8) !== 13 ||
    png.toString("ascii", 12, 16) !== "IHDR" ||
    png.toString("ascii", png.length - 8, png.length - 4) !== "IEND"
  )
    throw new SnapshotError("INVALID_IMAGE")
  const w = png.readUInt32BE(16),
    h = png.readUInt32BE(20)
  if (!w || !h || w > maxInputEdge || h > maxInputEdge || w * h > 16000000)
    throw new SnapshotError("IMAGE_TOO_LARGE")
  if (Math.abs(w * view.height - h * view.width) > Math.max(view.width, view.height))
    throw new SnapshotError("GEOMETRY_CHANGED")
  if (!region && Math.max(w, h) <= maxEdge && png.length <= maxOutput)
    return { data: png, width: w, height: h }
  const sx = w / view.width,
    sy = h / view.height
  const x = region ? Math.ceil((region.x * w) / view.width) : 0,
    y = region ? Math.ceil((region.y * h) / view.height) : 0
  const cw = region ? Math.floor(((region.x + region.width) * w) / view.width) - x : w
  const ch = region ? Math.floor(((region.y + region.height) * h) / view.height) - y : h
  if (cw < 1 || ch < 1) throw new SnapshotError("INVALID_REGION")
  const footprint = region
    ? { region: { x: x / sx, y: y / sy, width: cw / sx, height: ch / sy } }
    : {}
  try {
    const src = PNG.sync.read(png)
    const pack = (scale: number) => {
      const width = Math.max(1, Math.floor(cw * scale)),
        height = Math.max(1, Math.floor(ch * scale))
      const dest = new PNG({ width, height })
      if (scale === 1) PNG.bitblt(src, dest, x, y, cw, ch, 0, 0)
      else {
        for (let row = 0; row < height; row++) {
          const start = (y + Math.floor((row * ch) / height)) * w + x
          for (let col = 0; col < width; col++) {
            const pixel = src.data.readUInt32LE((start + Math.floor((col * cw) / width)) * 4)
            dest.data.writeUInt32LE(pixel, (row * width + col) * 4)
          }
        }
      }
      return { data: PNG.sync.write(dest, { deflateLevel: 3 }), width, height, ...footprint }
    }
    // Cap the requested footprint, not the full screen behind a small crop.
    // Both passes sample the native image to avoid compounding scale errors.
    const scale = Math.min(1, maxEdge / Math.max(cw, ch))
    if (region || scale < 1) {
      const projected = pack(scale)
      if (projected.data.length <= maxOutput) return projected
    }
    const reduced = pack(Math.min(scale, Math.sqrt(480000 / (cw * ch))))
    if (reduced.data.length <= maxOutput) return reduced
  } catch {
    throw new SnapshotError("INVALID_IMAGE")
  }
  throw new SnapshotError("IMAGE_TOO_LARGE")
}

/** Request a native still after the first tree and verify it against the next tree.
 * Keep the final observation as the only basis for subsequent actions. */
export async function captureView(
  session: DeviceSession & { bracketSnapshot?: BracketSnapshot },
  signal: AbortSignal,
  region?: Region,
  ime = false,
  compact?: boolean,
  maxEdge = maxInputEdge,
) {
  if (!Number.isSafeInteger(maxEdge) || maxEdge < 1) throw new SnapshotError("INVALID_IMAGE_SIZE")
  const main = { surfaceId: "main", ...(compact !== undefined ? { compact } : {}) }
  signal.throwIfAborted()
  const before = await session.observe({
    ...main,
    include: ime ? ["nodes", "image", "ime"] : ["nodes", "image"],
    maxImageBytes: 8 * 1024 * 1024,
  })
  signal.throwIfAborted()
  if (before.surfaceId !== main.surfaceId) throw new SnapshotError("GEOMETRY_CHANGED")
  if (region) {
    const { x, y, width, height } = region
    if (
      ![x, y, width, height].every(Number.isSafeInteger) ||
      x < 0 ||
      y < 0 ||
      width < 1 ||
      height < 1 ||
      x + width > before.width ||
      y + height > before.height
    )
      throw new SnapshotError("INVALID_REGION")
  }
  const bracket = session.bracketSnapshot?.(before.observationId)
  if (!before.image || before.image.mimeType !== "image/png")
    throw new SnapshotError("SNAPSHOT_UNAVAILABLE")
  const [view, bytes] = await Promise.all([
    session.observe(ime ? { ...main, include: ["nodes", "ime"] } : main),
    session.readBlob(before.image.blobId),
  ])
  signal.throwIfAborted()
  if (
    view.surfaceId !== main.surfaceId ||
    view.geometryVersion !== before.geometryVersion ||
    view.width !== before.width ||
    view.height !== before.height ||
    view.rotation !== before.rotation
  )
    throw new SnapshotError("GEOMETRY_CHANGED")
  const agreement = bracket ? bracket(view.observationId) : layout(before) === layout(view)
  const partial = typeof agreement === "object" ? agreement : undefined
  const stable = agreement !== false && (!ime || before.imeConnectionId === view.imeConnectionId)
  const { data, ...size } = projectImage(bytes, before, maxEdge, region)
  return {
    view:
      partial && view.nodes
        ? { ...view, nodes: view.nodes.filter((n) => n.ref !== partial.ref) }
        : view,
    stable,
    data,
    image: {
      ...size,
      mimeType: "image/png",
      source: "display.snapshot",
      alignment: partial ? "partial" : stable ? "bracketed" : "changed",
      ...(partial ? { excludedBounds: partial.excludedBounds } : {}),
    },
  }
}
