import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { audioOffsetUs, mixAudio, recordAudio } from "@reinkit/host"

const track = {
  clockDomain: "monotonic",
  format: {
    kind: "audio",
    codec: "pcm_s16le",
    sampleRate: 16000,
    channels: 1,
    audioSpecificConfig: Buffer.alloc(0),
  },
}
const left = {
  frameSeq: 1,
  ptsUs: 123n,
  keyframe: false,
  discontinuity: false,
  data: Buffer.from([4, 0, 4, 0]),
}
const right = { ...left, frameSeq: 2, ptsUs: 186n, data: Buffer.from([8, 0, 8, 0]) }

test("mix aligns audio packets and refuses incomparable time bases", () => {
  assert.equal(audioOffsetUs(track, right, track, left), 63n)
  assert.deepEqual(mixAudio(track, left, track, right).data, Buffer.from([2, 0, 6, 0, 4, 0]))
  assert.deepEqual(mixAudio(track, right, track, left).data, Buffer.from([2, 0, 6, 0, 4, 0]))
  assert.throws(() => audioOffsetUs(track, right, { ...track, clockDomain: "other" }, left))
  assert.throws(() => mixAudio(track, left, track, { ...right, ptsUs: 4000n }))
})
test("private WAV and ADTS output, no overwrite or partial recordings", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "reinkit-audio-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const path = join(folder, "clip.wav")
  const result = await recordAudio(track, [left, right], path)
  assert.equal(result.bytes, 52)
  const data = await readFile(path)
  assert.equal(data.toString("ascii", 0, 4), "RIFF")
  assert.equal(data.readUInt32LE(24), 16000)
  assert.equal(data.readUInt32LE(40), 8)
  assert.deepEqual(data.subarray(44), Buffer.concat([left.data, right.data]))
  await assert.rejects(recordAudio(track, [left], path), { code: "EEXIST" })
  const other = join(folder, "clip.aac")
  await assert.rejects(recordAudio(track, [left, { ...right, discontinuity: true }], other))
  await assert.rejects(readFile(other), { code: "ENOENT" })
  const aac = {
    ...track,
    format: { ...track.format, codec: "mp4a.40.2", audioSpecificConfig: Buffer.from([0x14, 8]) },
  }
  await recordAudio(aac, [left], other)
  const header = await readFile(other)
  assert.equal(header[0], 255)
  assert.equal(header[1], 241)
  assert.equal((header[2] >> 2) & 15, 8)
  assert.equal((header[4] << 3) | (header[5] >> 5), 11)
})
