// hosScrcpy takes an integer reduction factor. Rates use the same units as
// media.open, except at the Java boundary where the SDK accepts whole Mibit/s.
const presets = {
  low: { scale: 3, fps: 15, bitrate: 1_000_000 },
  medium: { scale: 2, fps: 30, bitrate: 4_000_000 },
  high: { scale: 1, fps: 30, bitrate: 8_000_000 },
  ultra: { scale: 1, fps: 60, bitrate: 16_000_000 },
} as const

export function videoProfile(options: Readonly<Record<string, unknown>>) {
  const { quality = "medium", codec = "avc1" } = options
  if (
    codec !== "avc1" ||
    typeof quality !== "string" ||
    !Object.hasOwn(presets, quality) ||
    Object.keys(options).some((k) => !["quality", "codec", "fps", "bitrate"].includes(k))
  )
    throw new Error("FORMAT_UNAVAILABLE")
  const {
    scale,
    fps: defaultFps,
    bitrate: defaultBitrate,
  } = presets[quality as keyof typeof presets]
  const { fps = defaultFps, bitrate = defaultBitrate } = options
  if (
    typeof fps !== "number" ||
    !Number.isInteger(fps) ||
    fps < 1 ||
    fps > 120 ||
    typeof bitrate !== "number" ||
    !Number.isInteger(bitrate) ||
    bitrate < 64000 ||
    bitrate > 100_000_000
  )
    throw new Error("FORMAT_UNAVAILABLE")
  return { scale, fps, bitrate, repeatMs: Math.round(1000 / fps) }
}
export type VideoProfile = ReturnType<typeof videoProfile>
