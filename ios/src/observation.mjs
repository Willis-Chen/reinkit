import { randomUUID } from "node:crypto"
import { MAX_CONTROL_BYTES } from "@reinkit/protocol"

// XCUIElementType raw values from XCUIAutomation. Unknown types remain distinguishable.
const roles = `Any Other Application Group Window Sheet Drawer Alert Dialog Button RadioButton
RadioGroup CheckBox DisclosureTriangle PopUpButton ComboBox MenuButton ToolbarButton Popover
Keyboard Key NavigationBar TabBar TabGroup Toolbar StatusBar Table TableRow TableColumn Outline
OutlineRow Browser CollectionView Slider PageIndicator ProgressIndicator ActivityIndicator
SegmentedControl Picker PickerWheel Switch Toggle Link Image Icon SearchField ScrollView ScrollBar
StaticText TextField SecureTextField DatePicker TextView Menu MenuItem MenuBar MenuBarItem Map WebView
IncrementArrow DecrementArrow Timeline RatingIndicator ValueIndicator SplitGroup Splitter
RelevanceIndicator ColorWell HelpTag Matte DockItem Ruler RulerMarker Grid LevelIndicator Cell
LayoutArea LayoutItem Handle Stepper Tab TouchBar StatusItem`.split(/\s+/)

export function observation(root, geometryVersion, bundleId) {
  if (!bundleId || typeof bundleId !== "string") throw new Error("INVALID_TREE")
  const observationId = randomUUID()
  const nodes = []
  function visit(element, parent, depth, protectedParent) {
    if (depth > 128 || nodes.length >= 8000) throw new Error("TREE_TOO_LARGE")
    const { type, rect, children = [] } = element
    const { x, y, width, height } = rect
    if (
      !Number.isSafeInteger(type) ||
      type < 0 ||
      !Array.isArray(children) ||
      ![x, y, width, height].every(Number.isFinite) ||
      width < 0 ||
      height < 0
    )
      throw new Error("INVALID_TREE")
    const role = roles[type] ?? `Type${type}`
    const sensitive = protectedParent || role === "SecureTextField"
    const ref = `${observationId}.${nodes.length}`
    const name = sensitive
      ? ""
      : ([element.label, element.id, element.value].find(
          (v) => typeof v === "string" && v.trim().length > 0,
        ) ?? "")
    nodes.push({
      ref,
      parent,
      depth,
      role,
      name: depth === 0 ? name || bundleId : name,
      ...(depth === 0 ? { package: bundleId } : {}),
      sensitive,
      value:
        !sensitive && ["string", "number", "boolean"].includes(typeof element.value)
          ? String(element.value)
          : "",
      id: !sensitive && typeof element.id === "string" ? element.id : "",
      bounds: [x, y, x + width, y + height].map(Math.round),
      enabled: element.enabled === true,
      visible:
        width > 0 &&
        height > 0 &&
        x < root.rect.width &&
        y < root.rect.height &&
        x + width > 0 &&
        y + height > 0,
      editable: !sensitive && ["TextField", "TextView", "SearchField"].includes(role),
      focused: element.focused === true,
      selected: element.selected === true,
    })
    for (const child of children) visit(child, ref, depth + 1, sensitive)
  }
  visit(root, undefined, 0, false)
  const width = Math.round(root.rect.width)
  const height = Math.round(root.rect.height)
  if (width <= 0 || height <= 0 || nodes[0].role !== "Application") throw new Error("INVALID_TREE")
  const view = { observationId, surfaceId: "main", geometryVersion, width, height, nodes }
  if (Buffer.byteLength(JSON.stringify(view)) > MAX_CONTROL_BYTES - 1024)
    throw new Error("TREE_TOO_LARGE")
  return view
}
