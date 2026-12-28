import assert from "node:assert/strict"
import { test } from "node:test"
import { AndroidUi, uiActionHints, uiViewport } from "@reinkit/host"

const binding = { runtimeId: "runtime", sessionId: "session" }
const row = { ref: "shell-a", name: "Hello", role: "button", bounds: [0, 0, 10, 20] }
test("UI selectors stay session-bound, ambiguity fails and fresh observations gate actions", async () => {
  const ui = new AndroidUi(
    {
      request: async (method, p) => {
        assert.equal(method, "android.invoke")
        assert.equal(p.sessionId, binding.sessionId)
        assert.equal(p.operation, "ui.find")
        assert.equal(p.params.selector.name, "Hello")
        return { ok: true, truncated: false, nodes: [row, { ...row, ref: "shell-b" }] }
      },
    },
    binding,
  )
  await assert.rejects(ui.find({ name: "Hello" }), /AMBIGUOUS_NODE/)
  assert.equal((await ui.findAll({ name: "Hello" })).length, 2)
  assert.throws(() => AndroidUi.action({ nodes: [row] }, "other", "activate"), /STALE_NODE/)
  assert.deepEqual(AndroidUi.action({ nodes: [row] }, row.ref, "activate"), {
    type: "activate",
    target: { ref: row.ref },
  })
})
test("AndroidUi only accepts an explicit tree mode when the native backend confirms it", async () => {
  const requests = []
  const ui = new AndroidUi(
    {
      request: async (_, { params }) => {
        requests.push(params)
        return {
          ok: true,
          backend: "shell",
          truncated: false,
          nodes: [row],
          ...(params.compact === false ? { compact: false } : {}),
        }
      },
    },
    binding,
  )
  await ui.tree()
  assert.equal((await ui.find({ name: "Hello" }, { compact: false })).ref, row.ref)
  await assert.rejects(ui.tree({ compact: true }), /UNSUPPORTED_TREE_MODE/)
  assert.deepEqual(requests, [
    {},
    { compact: false, selector: { name: "Hello" } },
    { compact: true },
  ])
})

test("partial trees never imply absence", async () => {
  const ui = new AndroidUi(
    { request: async () => ({ ok: true, truncated: true, nodes: [] }) },
    binding,
  )
  await assert.rejects(ui.find({ name: "missing" }), /PARTIAL_TREE/)
  await assert.rejects(ui.changes([]), /PARTIAL_TREE/)
})

test("centers are withheld for a displaced activity, even when the target itself fits", () => {
  const view = { width: 1080, height: 2424 }
  const root = { visible: true, bounds: [184, 0, 1264, 2424] }
  const shifted = uiViewport({ ...view, nodes: [root] })
  assert.equal(shifted.shifted, true)
  assert.equal(shifted.center([184, 100, 330, 200]), undefined)
  assert.equal(
    uiViewport({ ...view, nodes: [{ ...root, bounds: [-50, 0, 1030, 2424] }] }).shifted,
    true,
  )
  const normal = uiViewport({
    ...view,
    nodes: [
      { ...root, bounds: [0, 0, 1080, 2424] },
      { ...root, parent: "carousel" },
      { ...root, scrollable: true },
      { ...root, visible: false },
      { ...root, bounds: [184, 100, 1264, 180] },
    ],
  })
  assert.equal(normal.shifted, false)
  assert.deepEqual(normal.center([0, 100, 146, 201]), { x: 73, y: 150 })
  for (const invalid of [[1020, 0, 1186, 50], [1, 2, 1, 5], [0, 0, 2], [0, 2424, 8, 2425], null])
    assert.equal(normal.center(invalid), undefined)
})

test("duplicate hints use only local visible non-editable sibling actions", () => {
  const menu = {
    ref: "a",
    parent: "top",
    name: "More options",
    role: "image",
    visible: true,
    sensitive: false,
    enabled: true,
    clickable: true,
  }
  const button = { ...menu, role: "button", name: "Add", ref: "add" }
  const nodes = [
    menu,
    { ...button, name: "hidden", ref: "secret", sensitive: true },
    { ...button, name: "input", ref: "input", editable: true },
    { ...button, name: "invisible", ref: "inv", visible: false },
    { ...button, name: "disabled", ref: "dis", enabled: false },
    button,
    { ...menu, ref: "b", parent: "selection" },
    { ...button, ref: "edit", parent: "selection", name: "Edit" },
    { ...menu, ref: "c", parent: undefined },
    { ...menu, ref: "d", parent: undefined },
  ]
  assert.deepEqual(
    [...uiActionHints(nodes)],
    [
      ["a", "1/4 · Add"],
      ["b", "2/4 · Edit"],
      ["c", "3/4"],
      ["d", "4/4"],
    ],
  )
  assert.equal(uiActionHints([menu]).size, 0)
  assert.equal(nodes[0].name, "More options")
})
