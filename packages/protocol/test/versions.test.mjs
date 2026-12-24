import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { negotiateVersion } from "@reinkit/protocol"

const cases = JSON.parse(
  readFileSync(new URL("../../../protocol/fixtures/versions.json", import.meta.url), "utf8"),
)
assert.ok(cases.length)
for (const { offered, expected } of cases) {
  test(`negotiate ${JSON.stringify(offered)}`, () => {
    assert.equal(negotiateVersion(offered) ?? null, expected)
  })
}
