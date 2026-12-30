import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  actionSequence,
  decodeFrame,
  decodeRequest,
  decodeServerFrame,
  decodeServerMessage,
  encodeFrame,
  encodeRequest,
  encodeServerMessage,
  FrameReader,
  mediaHeader,
  orderedActionId,
  payloadLimits,
  SnapshotSlot,
} from "@reinkit/protocol"

const fixture = (name) =>
  JSON.parse(
    readFileSync(new URL(`../../../protocol/fixtures/${name}.json`, import.meta.url), "utf8"),
  )
const { calls, bad, invalid, event } = fixture("control")
test("ordered actions have one canonical spelling across runtimes", () => {
  for (const [id, n] of fixture("control").actionSequences) {
    assert.equal(actionSequence(id), n ?? undefined)
    if (n !== null) assert.equal(orderedActionId(n), id)
  }
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => orderedActionId(invalid), RangeError)
})
const { track, audio, frames, broken } = fixture("media")
const envelope = { jsonrpc: "2.0", id: "q1" }
test("playback sources round trip without changing scope", () => {
  for (const source of fixture("control").playbackSources) {
    const params = { runtimeId: "r1", sessionId: "s1", ...source }
    const request = { ...envelope, method: "media.open", params }
    assert.deepEqual(decodeRequest(encodeRequest(request)), request)
  }
})
for (const [method, [params, result]] of Object.entries(calls)) {
  test(`control: ${method}`, () => {
    const request = { ...envelope, method, params }
    assert.deepEqual(decodeRequest(encodeRequest(request)), request)
    const reply = { ...envelope, result }
    assert.deepEqual(
      decodeServerMessage(encodeServerMessage(reply, method), () => method),
      reply,
    )
  })
}
test("optional IME observations distinguish connections from numeric window IDs", () => {
  const { imeConnectionId, ...plain } = calls.observe[1]
  const decode = (result) =>
    decodeServerMessage(JSON.stringify({ ...envelope, result }), () => "observe").result
  assert.equal(typeof imeConnectionId, "string")
  assert.deepEqual(decode(plain), plain)
  for (const invalid of ["", 12, null])
    assert.throws(() => decode({ ...plain, imeConnectionId: invalid }))
})
test("optional observation rotation is a quarter turn on the wire", () => {
  const sample = calls.observe[1]
  const decode = (result) =>
    decodeServerMessage(JSON.stringify({ ...envelope, result }), () => "observe").result
  assert.equal(decode(sample).rotation, undefined)
  for (const rotation of [0, 1, 2, 3]) {
    const result = { ...sample, rotation, truncated: false }
    assert.deepEqual(decode(result), result)
  }
  for (const rotation of [-1, 0.5, 4, 90]) assert.throws(() => decode({ ...sample, rotation }))
})
test("native images have bounded single-use grants, separate from HTTP and media", () => {
  const image = new SnapshotSlot()
  const data = new Uint8Array([1, 2, 3])
  assert.throws(() => image.put(data, "pic", 100, 2), /IMAGE_TOO_LARGE/)
  assert.deepEqual(image.put(data, "pic", 100), calls.observe[1].image)
  const ticket = image.open("pic", "example", 100)
  assert.deepEqual(ticket, fixture("control").snapshotTicket)
  const wire = { ...envelope, result: ticket }
  assert.deepEqual(
    decodeServerMessage(encodeServerMessage(wire, "blob.open"), () => "blob.open"),
    wire,
  )
  assert.throws(() =>
    decodeServerMessage(
      JSON.stringify({ ...wire, result: { ...ticket, transport: "other" } }),
      () => "blob.open",
    ),
  )
  assert.throws(() => image.open("pic", "other", 100), /BLOB_UNAVAILABLE/)
  assert.equal(image.take("/v1/media", "Bearer example", 100), undefined)
  assert.equal(image.take("/v1/blobs/pic", "Bearer other", 100), undefined)
  assert.deepEqual(image.take("/v1/blobs/pic", "Bearer example", 100), data)
  assert.equal(image.take("/v1/blobs/pic", "Bearer example", 100), undefined)
  image.put(data, "old", 200)
  image.put(data, "new", 210)
  image.clear("old")
  assert.throws(() => image.open("old", "other", 220), /BLOB_UNAVAILABLE/)
  image.open("new", "next", 220)
  assert.equal(image.take("/v1/blobs/new", "Bearer next", 5210), undefined)
})
test("events and failures cannot masquerade as success", () => {
  for (const message of [
    event,
    { ...envelope, error: { code: -32000, message: "denied", data: { code: "CONTROL_BUSY" } } },
  ])
    assert.deepEqual(
      decodeServerMessage(encodeServerMessage(message), () => undefined),
      message,
    )
  for (const raw of [
    { ...event, id: "q" },
    { ...envelope, result: { ok: true }, error: { code: 1, message: "bad" } },
    { ...envelope, result: { ok: true } },
  ])
    assert.throws(() => decodeServerMessage(JSON.stringify(raw), () => "wait"))
})
test("reject malformed envelopes, invalid parameters and oversized UTF-8", () => {
  for (const [text, code] of invalid) assert.throws(() => decodeRequest(text), { code })
  for (const [method, params] of bad)
    assert.throws(() => decodeRequest(JSON.stringify({ ...envelope, method, params })), {
      code: -32602,
    })
  assert.throws(() => decodeRequest("界".repeat(350000)), { code: -32600 })
})
test("media fixtures include unsigned maxima, offsets and reserved bits", () => {
  for (const header of [track, audio]) assert.deepEqual(mediaHeader.parse(header), header)
  for (const [kind, frameSeq, pts, keyframe, discontinuity, data, hex] of frames) {
    const frame = {
      frameSeq,
      ptsUs: BigInt(pts),
      keyframe,
      discontinuity,
      data: Uint8Array.from(Buffer.from(data, "hex")),
    }
    assert.equal(Buffer.from(encodeFrame(kind, frame)).toString("hex"), hex)
    const padded = Uint8Array.from(Buffer.from(`ff${hex}ff`, "hex"))
    assert.deepEqual(decodeFrame(kind, padded.subarray(1, -1)), frame)
    assert.throws(() =>
      encodeFrame(kind, { ...frame, data: new Uint8Array(payloadLimits[kind] + 1) }),
    )
  }
  for (const [kind, hex] of broken) assert.throws(() => decodeFrame(kind, Buffer.from(hex, "hex")))
})
test("skip dependent pictures after gaps and reject replay", () => {
  const reader = new FrameReader("video")
  const read = (seq, keyframe) =>
    reader.read(
      encodeFrame("video", {
        frameSeq: seq,
        keyframe,
        discontinuity: false,
        ptsUs: 1n,
        data: new Uint8Array([1]),
      }),
    )
  assert.equal(read(1, false), undefined)
  assert.ok(read(2, true).discontinuity)
  assert.equal(read(3, false).discontinuity, false)
  assert.equal(read(5, false), undefined)
  assert.ok(read(6, true).discontinuity)
  assert.throws(() => read(6, true))
})

test("only ordered, complete and correlated UI parts resolve a request", () => {
  const { uiChunk } = fixture("control")
  const parts = []
  const frame = (msg) =>
    decodeServerFrame(
      JSON.stringify(msg),
      () => "observe",
      (id) => (id === "q1" ? parts : undefined),
    )
  const marker = { ...envelope, result: { uiChunks: 1 } }
  assert.throws(() => frame(marker), /Missing/)
  assert.throws(() => frame({ ...uiChunk, params: { ...uiChunk.params, id: "other" } }), /Invalid/)
  assert.equal(frame(uiChunk), undefined)
  assert.throws(() => frame(uiChunk), /Invalid/)
  assert.throws(() => frame({ ...envelope, result: { uiChunks: 2 } }), /Incomplete/)
  parts[0] = JSON.stringify({ ...envelope, result: calls.observe[1], id: "other" })
  assert.throws(() => frame(marker), /mismatch/)
  parts[0] = JSON.stringify({ ...envelope, result: {} })
  assert.throws(() => frame(marker), /Invalid/)
  parts[0] = JSON.stringify({ ...envelope, result: calls.observe[1] })
  assert.deepEqual(frame(marker).result, calls.observe[1])
})
