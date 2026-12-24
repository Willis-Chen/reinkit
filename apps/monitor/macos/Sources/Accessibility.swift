import AppKit

// SwiftUI can defer creation of its accessibility children until assistive access starts.
// Publish device roots directly alongside the standard window content and controls.
@MainActor
final class MonitorWindow: NSWindow {
  weak var fleet: Fleet?

  override func accessibilityChildren() -> [Any]? {
    let standard = super.accessibilityChildren() ?? []
    let groups =
      fleet?.tiles.compactMap { tile -> DeviceGroup? in
        guard tile.visible, tile.phase == .live, tile.screen.window === self,
          !tile.screen.visibleRect.intersection(tile.screen.picture).isEmpty
        else { return nil }
        return tile.screen.group
      } ?? []
    return standard + groups
  }
}

@MainActor
final class DeviceGroup: NSAccessibilityElement {
  weak var surface: TouchSurface?
  enum Status: String {
    case loading = "刷新中"
    case submitted = "等待操作回执"
    case empty = "暂无控件"
    case unconfirmed = "操作未确认"
    case ready = ""
  }
  var deviceLabel = ""
  var showsTreeStatus = true
  var status: Status = .loading {
    didSet {
      let suffix = !showsTreeStatus || status == .ready ? "" : " · " + status.rawValue
      let label = deviceLabel + suffix
      guard accessibilityLabel() != label else { return }
      setAccessibilityLabel(label)
      NSAccessibility.post(element: self, notification: .titleChanged)
    }
  }
  // Enumerating the window or displaying video alone must not poll remote UI trees.
  private var requestedUntil = ContinuousClock.now
  var wantsTree: Bool { ContinuousClock.now < requestedUntil }

  override func accessibilityChildren() -> [Any]? {
    requestedUntil = .now + .seconds(3)
    return super.accessibilityChildren()
  }

  override func accessibilityParent() -> Any? { surface?.window }
  override func accessibilityFrame() -> NSRect {
    guard let surface, let window = surface.window else { return .zero }
    return window.convertToScreen(surface.convert(surface.picture, to: nil))
  }
  override func accessibilityHitTest(_ point: NSPoint) -> Any? {
    var result: AnyObject = self
    var children = accessibilityChildren()
    while let child = children?.compactMap({ $0 as? DeviceElement }).last(where: {
      $0.accessibilityFrame().contains(point)
    }) {
      result = child
      children = child.accessibilityChildren()
    }
    return result
  }
}

struct RemoteNode: Decodable, Equatable {
  let ref, name, role: String
  let parent: String?
  let bounds: [Int]
  let enabled, clickable, focused, checked, selected: Bool

  func area(width: Int, height: Int) -> CGRect? {
    guard width > 0, height > 0, bounds.count == 4 else { return nil }
    let b = bounds.map { CGFloat($0) }
    guard b[2] > b[0], b[3] > b[1] else { return nil }
    let rect = CGRect(x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1])
      .intersection(CGRect(x: 0, y: 0, width: width, height: height))
    guard !rect.isEmpty else { return nil }
    return rect.applying(.init(scaleX: 1 / CGFloat(width), y: 1 / CGFloat(height)))
  }

  var nativeRole: NSAccessibility.Role {
    switch role.lowercased() {
    case "button", "icon": .button
    case "editable", "textbox", "textfield", "textview", "searchfield": .textField
    case "checkbox", "switch": .checkBox
    case "text", "statictext": .staticText
    case "image": .image
    case "link": .link
    case "list", "table", "collectionview": .list
    default: .group
    }
  }
}

@MainActor
final class DeviceElement: NSAccessibilityElement {
  weak var surface: TouchSurface?
  var area = CGRect.zero
  var ref = ""
  var actionable = false

  override func accessibilityFrame() -> NSRect {
    guard let surface, let window = surface.window else { return .zero }
    let rect = surface.pictureRect(area)
    return window.convertToScreen(surface.convert(rect, to: nil))
  }

  override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool {
    if selector == #selector(accessibilityPerformPress) {
      return actionable && surface?.interactive == true
    }
    return super.isAccessibilitySelectorAllowed(selector)
  }

  override func accessibilityPerformPress() -> Bool {
    guard actionable, let surface, surface.interactive, surface.elements[ref] === self,
      let observation = surface.observation, let stream = surface.stream
    else { return false }
    guard surface.onPress?(ref, observation, stream) == true else { return false }
    // AX clients can submit a second press before the service replies.
    surface.clearTree(.submitted)
    return true
  }
}

extension TouchSurface {
  func clearTree(_ status: DeviceGroup.Status = .loading) {
    tree = []
    observation = nil
    group.status = status
    guard !elements.isEmpty else { return }
    elements.removeAll()
    group.setAccessibilityChildren([])
    NSAccessibility.post(element: group, notification: .layoutChanged)
  }

  func updateTree(_ event: Event, unconfirmed: Bool = false) {
    guard group.status != .submitted else { return }
    guard let nodes = event.nodes, !nodes.isEmpty, let observationId = event.observationId,
      let width = event.width, let height = event.height, width > 0, height > 0
    else {
      clearTree(unconfirmed ? .unconfirmed : .empty)
      return
    }
    guard let scope = group.accessibilityIdentifier() else {
      clearTree()
      return
    }
    observation = observationId
    group.status = unconfirmed ? .unconfirmed : .ready
    guard tree != nodes else { return }
    tree = nodes
    var next: [String: DeviceElement] = [:]
    var roots: [DeviceElement] = []
    var children: [String: [DeviceElement]] = [:]
    // Providers emit preorder. A missing/invisible ancestor promotes its children to this device.
    for node in nodes where node.bounds.count == 4 && next[node.ref] == nil {
      guard let area = node.area(width: width, height: height) else { continue }
      let item = elements[node.ref] ?? DeviceElement()
      item.surface = self
      item.ref = node.ref
      item.area = area
      item.actionable = node.enabled && node.clickable
      item.setAccessibilityElement(true)
      item.setAccessibilityRole(node.nativeRole)
      item.setAccessibilityIdentifier("\(scope).\(node.ref)")
      item.setAccessibilityLabel(node.name)
      item.setAccessibilityEnabled(node.enabled)
      item.setAccessibilitySelected(node.selected)
      item.setAccessibilityFocused(node.focused)
      if node.nativeRole == .checkBox { item.setAccessibilityValue(node.checked) }
      if node.nativeRole == .textField || node.nativeRole == .staticText {
        item.setAccessibilityValue(node.name)
      }
      if let key = node.parent, let parent = next[key] {
        item.setAccessibilityParent(parent)
        children[key, default: []].append(item)
      } else {
        item.setAccessibilityParent(group)
        roots.append(item)
      }
      next[node.ref] = item
    }
    let changed = elements.keys != next.keys
    for (key, item) in next { item.setAccessibilityChildren(children[key] ?? []) }
    elements = next
    group.setAccessibilityChildren(roots)
    if changed { NSAccessibility.post(element: group, notification: .layoutChanged) }
  }
}
