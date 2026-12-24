import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const [mode, signer] = process.argv.slice(2)
assert(mode === "debug" || mode === "release")
const debug = readFileSync(
  new URL("../android/signing/debug.sha256", import.meta.url),
  "utf8",
).trim()
assert.match(debug, /^[a-f0-9]{64}$/)

function certificate(name) {
  const apk =
    mode === "debug"
      ? `android/${name}/build/outputs/apk/debug/${name}-debug.apk`
      : join(process.env.REINKIT_PACK_DIR, `${name}.apk`)
  const report = execFileSync(signer, ["verify", "--print-certs", apk], { encoding: "utf8" })
  const certs = Array.from(
    report.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([0-9a-f]{64})\r?$/gim),
    (match) => match[1].toLowerCase(),
  )
  assert.equal(certs.length, 1, `Expected exactly one verified signer for ${apk}`)
  return certs[0]
}

const actual = certificate("shell")
assert.equal(
  certificate("companion"),
  actual,
  "Shell and Companion must use the same signing certificate",
)
if (mode === "debug") assert.equal(actual, debug, "Unexpected project debug signing certificate")
else assert.notEqual(actual, debug, "Never use the shared test key for a release")
console.log(`Android ${mode} · Shell and Companion verified · SHA-256 ${actual}`)
