import assert from "node:assert/strict"
import test from "node:test"
import { checkNext, files, releaseState, versionOf } from "./release-ci.mjs"

test("publish only stable version tags that advance npm latest", () => {
  assert.equal(versionOf("v0.1.1"), "0.1.1")
  for (const tag of ["0.1.1", "v01.1.1", "v1.2", "v0.1.1-beta", "v1.0.0/foo", "v1.2.3;id"])
    assert.throws(() => versionOf(tag))
  const npm = { "dist-tags": { latest: "0.1.9" }, versions: { "1.0.0": {} } }
  checkNext("0.1.10", npm)
  checkNext("0.2.0", npm)
  for (const version of ["0.1.9", "0.1.8", "1.0.0"]) assert.throws(() => checkNext(version, npm))
})

test("support a GitHub UI release or a tag push without replacing files", () => {
  const version = "0.1.1"
  const assets = files(version).map((name) => ({ name }))
  assert.equal(releaseState(null, version), "create")
  assert.equal(releaseState({ assets: [] }, version), "upload")
  assert.equal(releaseState({ assets }, version), "complete")
  assert.throws(() => releaseState({ assets: assets.slice(1) }, version))
  assert.throws(() => releaseState({ prerelease: true, assets: [] }, version))
  assert.throws(() => releaseState({ draft: true, assets: [] }, version))
})
