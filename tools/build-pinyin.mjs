// Optional dictionary refresh. Android builds use the checked-in result and never download data.
import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import { writeFile } from "node:fs/promises"

const root = "https://android.googlesource.com/platform/packages/inputmethods/PinyinIME"
const source = `${root}/+/49aebad1c1cfbbcaa9288ffed5161e79e57c3679`
const assets = new URL("../android/companion/src/main/assets/", import.meta.url)
async function blob(path, id) {
  const response = await fetch(`${source}/${path}?format=TEXT`)
  assert(response.ok, `Download ${path}: ${response.status}`)
  const bytes = Buffer.from(await response.text(), "base64")
  const digest = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes)
  assert.equal(digest.digest("hex"), id)
  return bytes
}

const path = "jni/data/rawdict_utf16_65105_freq.txt"
const bytes = await blob(path, "28805ba68eb8df265c1d227fb99e841ff3302aef")
const notice = await blob("NOTICE", "64aaa8dbd68e6917b35c02655ba2f8d763165368")
const words = new Map()
const partial = new Map()
function add(index, key, word, frequency) {
  if (!index.has(key)) index.set(key, new Map())
  const group = index.get(key)
  group.set(word, Math.max(group.get(word) ?? 0, frequency))
}

let total = 0
for (const line of new TextDecoder("utf-16le").decode(bytes).trim().split(/\r?\n/)) {
  const [word, weight, , ...syllables] = line.split(/\s+/)
  const key = syllables.join("")
  assert(/^[a-z]+$/.test(key) && key.length <= 20 && word.length === syllables.length)
  const frequency = Number(weight)
  total += frequency
  add(words, key, word, frequency)
  // Keep explicit vowel boundaries too, so xi'an prioritizes 西安 over 先.
  const explicit = syllables.join("'").replaceAll(/'(?![aeo])/g, "")
  if (explicit !== key) add(words, explicit, word, frequency)
  if (word.length === 1) {
    for (let i = 1; i < key.length; i++) add(partial, key.slice(0, i), word, frequency)
  }
}
// Common modern vocabulary missing from the original dictionary.
for (const [key, word] of [
  ["anzhuo", "安卓"],
  ["weixin", "微信"],
  ["biaoqingbao", "表情包"],
]) {
  add(words, key, word, 5000)
}
for (const key of ["nue", "lue"]) words.set(key.replace("u", "v"), words.get(key))

// Each row stores the best word's negative log probability and all alternatives in rank order.
// A cost of zero marks incomplete syllables, which cannot participate in phrase segmentation.
function row(key) {
  const exact = words.get(key)
  const entries = [...(exact ?? partial.get(key))].sort((a, b) => b[1] - a[1])
  const cost = exact ? Math.round(10 * Math.log(total / entries[0][1])) : 0
  const candidates = entries.slice(0, exact ? entries.length : 12).map(([word]) => word)
  return [key, cost, ...candidates].join(" ")
}
const keys = [...new Set([...words.keys(), ...partial.keys()])].sort()
await writeFile(new URL("pinyin.txt", assets), `${keys.map(row).join("\n")}\n`)
await writeFile(
  new URL("pinyin-NOTICE.txt", assets),
  `Derived from Android Open Source Project PinyinIME
${source}/${path}
ReinKit converted, grouped and ranked entries, added spelling variants,
prefix suggestions and additional vocabulary. See tools/build-pinyin.mjs.
${notice.toString().trimEnd()}\n`,
)
