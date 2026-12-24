import assert from "node:assert/strict"
import test from "node:test"
import { captureView, decodeVideoFrame } from "@reinkit/host"

const format = {
  kind: "video",
  codec: "avc1",
  width: 64,
  height: 48,
  surfaceId: "main",
  geometryVersion: 1,
}
const idr = {
  frameSeq: 1,
  ptsUs: 1n,
  keyframe: true,
  discontinuity: false,
  data: Buffer.from([0, 0, 0, 1, 0x65]),
}

test("video decoding needs a bounded group with a valid recovery point", async () => {
  await assert.rejects(decodeVideoFrame(format, [idr], { maxPixels: 0 }), /Invalid pixel limit/)
  await assert.rejects(decodeVideoFrame(format, []), /Invalid video group/)
  await assert.rejects(decodeVideoFrame(format, Array(257).fill(idr)), /Invalid video group/)
  await assert.rejects(decodeVideoFrame(format, [{ ...idr, keyframe: false }]), /Missing keyframe/)
  await assert.rejects(decodeVideoFrame(format, [idr, idr]), /Invalid video order/)
  await assert.rejects(
    decodeVideoFrame(format, [idr, { ...idr, frameSeq: 3, ptsUs: 3n, keyframe: false }]),
    /Missing keyframe/,
  )
  await assert.rejects(
    decodeVideoFrame(format, [
      idr,
      { ...idr, frameSeq: 2, ptsUs: 2n, keyframe: false, discontinuity: true },
    ]),
    /Missing keyframe/,
  )
})

test("Host video conversion supports cancellation and surfaces unavailable decoders", async () => {
  const ctl = new AbortController()
  ctl.abort()
  await assert.rejects(decodeVideoFrame(format, [idr], { signal: ctl.signal }), {
    name: "AbortError",
  })
  await assert.rejects(decodeVideoFrame(format, [idr], { ffmpeg: "reinkit-absent-ffmpeg" }), {
    code: "ENOENT",
  })
})

test("native still never requests a video source, crops in screen units and checks the next view", async () => {
  const { PNG } = await import("pngjs")
  const png = new PNG({ width: 64, height: 48 })
  png.data.fill(186)
  const original = PNG.sync.write(png)
  const before = {
    surfaceId: "main",
    width: 32,
    height: 24,
    geometryVersion: 1,
    observationId: "first",
    image: { blobId: "still", mimeType: "image/png" },
  }
  const after = {
    surfaceId: "main",
    width: 32,
    height: 24,
    geometryVersion: 1,
    observationId: "second",
  }
  const sample = (view = after, bytes = original, initial = before, region = undefined) =>
    captureView(
      {
        observe: async (args) => (args.include?.includes("image") ? initial : view),
        openMedia: () => assert.fail("must never touch the encoder"),
        readBlob: async (id) => {
          assert.equal(id, "still")
          return bytes
        },
      },
      new AbortController().signal,
      region,
    )
  const shot = await sample()
  assert.equal(shot.view.observationId, "second")
  assert.equal(shot.image.source, "display.snapshot")
  assert(!("streamId" in shot.image))
  assert.deepEqual(shot.data, original)
  const area = { x: 1, y: 2, width: 4, height: 3 }
  const crop = await sample(after, original, before, area)
  assert.deepEqual(crop.image.region, area)
  assert.equal(crop.image.width, 8)
  assert.equal(crop.image.height, 6)
  assert.equal(PNG.sync.read(crop.data).data[0], 186)
  for (const change of [
    { geometryVersion: 2 },
    { width: 31 },
    { rotation: 2 },
    { surfaceId: "display:2" },
  ])
    await assert.rejects(sample({ ...after, ...change }), /GEOMETRY_CHANGED/)
  await assert.rejects(sample(after, Buffer.alloc(80)), /INVALID_IMAGE/)
  await assert.rejects(sample(after, original, after), /SNAPSHOT_UNAVAILABLE/)
  assert.equal((await sample({ ...after, nodes: [{ name: "different" }] })).stable, false)
})

test("a failed or superseded screenshot never switches to streaming", async () => {
  const controller = new AbortController()
  const session = {
    observe: async () => ({
      surfaceId: "main",
      width: 20,
      height: 18,
      image: { blobId: "x", mimeType: "image/png" },
    }),
    readBlob: async () => {
      throw Error("BLOB_UNAVAILABLE")
    },
    openMedia: () => assert.fail("must never open a stream"),
  }
  await assert.rejects(captureView(session, controller.signal), /BLOB_UNAVAILABLE/)
  controller.abort()
  await assert.rejects(captureView(session, controller.signal), { name: "AbortError" })
})

test("crop bounds are checked before decoding, invalid screen regions never open media", async () => {
  const session = {
    observe: async () => ({ surfaceId: "main", width: 100, height: 80 }),
    openMedia: () => assert.fail(),
  }
  for (const crop of [
    { x: 5, y: 0, width: 96, height: 40 },
    { x: -1, y: 1, width: 3, height: 3 },
    { x: 1, y: 2, width: 0, height: 1 },
    { x: 1, y: 2, width: 4.5, height: 3 },
  ]) {
    await assert.rejects(captureView(session, new AbortController().signal, crop), /INVALID_REGION/)
    await assert.rejects(decodeVideoFrame(format, [idr], { crop }), /Invalid crop/)
  }
})
