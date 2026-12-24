import assert from "node:assert/strict"
import test from "node:test"
import { sample } from "../dist/video.js"

test("Annex B to CoreMedia separates SPS/PPS with mixed start code lengths", () => {
  const packet = Buffer.from("0000000167000003010200000168010000000106120000016503", "hex")
  const actual = sample(packet, "avc1", true)
  assert.deepEqual(
    actual.parameters.map((x) => Buffer.from(x, "base64").toString("hex")),
    ["670000030102", "6801"],
  )
  assert.equal(actual.payload.toString("hex"), "000000020612000000026503")
})

test("HEVC puts VPS first, delta frames omit initialization, malformed samples fail", () => {
  const actual = sample(
    Buffer.from("0000014201000001440200000140030000012605", "hex"),
    "hvc1",
    true,
  )
  assert.deepEqual(
    actual.parameters.map((x) => Buffer.from(x, "base64").toString("hex")),
    ["4003", "4201", "4402"],
  )
  assert.equal(actual.payload.toString("hex"), "000000022605")
  assert.equal(sample(Buffer.from("0000014102", "hex"), "avc1", false).parameters, undefined)
  for (const bytes of ["", "000001", "0000016501", "00000168010000016702", "0000010000016501"]) {
    assert.throws(() => sample(Buffer.from(bytes, "hex"), "avc1", true))
  }
})
