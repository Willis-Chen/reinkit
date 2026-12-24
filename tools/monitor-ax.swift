// Only invoked for the test application's pid and the two dedicated emulator fixtures.
import ApplicationServices
import Foundation

func attribute(_ element: AXUIElement, _ key: String) -> AnyObject? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else {
    return nil
  }
  return value
}

func button(_ root: AXUIElement, _ serial: String? = nil, depth: Int = 0, inside: Bool = false)
  -> AXUIElement?
{
  guard depth < 64 else { return nil }
  let identifier = attribute(root, kAXIdentifierAttribute) as? String
  let match: Bool
  let inDevice: Bool
  if let serial {
    let group = "reinkit." + serial
    inDevice =
      inside
      || (identifier == group && attribute(root, kAXRoleAttribute) as? String == kAXGroupRole)
    match = inDevice && identifier?.hasPrefix(group + ".") == true
  } else {
    // The native toolbar must remain discoverable alongside the Android controls.
    if identifier?.hasPrefix("reinkit.") == true { return nil }
    inDevice = false
    match = true
  }
  if match
    && attribute(root, kAXRoleAttribute) as? String == kAXButtonRole
    && [kAXTitleAttribute, kAXDescriptionAttribute].contains(where: {
      attribute(root, $0) as? String == (serial == nil ? "全部停止" : "ReinKit button")
    })
  {
    return root
  }
  for child in attribute(root, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
    if CFEqual(child, root) { continue }
    if let found = button(child, serial, depth: depth + 1, inside: inDevice) { return found }
  }
  return nil
}

func navigationButtons(_ root: AXUIElement, depth: Int = 0) -> [AXUIElement] {
  guard depth < 64 else { return [] }
  let identifier = attribute(root, kAXIdentifierAttribute) as? String ?? ""
  if identifier.hasPrefix("reinkit.") { return [] }
  if identifier.hasPrefix("monitor.key.") { return [root] }
  let children = attribute(root, kAXChildrenAttribute) as? [AXUIElement] ?? []
  return children.flatMap { navigationButtons($0, depth: depth + 1) }
}

func frame(_ element: AXUIElement) -> CGRect? {
  var origin = CGPoint.zero
  var size = CGSize.zero
  guard let position = attribute(element, kAXPositionAttribute),
    let dimensions = attribute(element, kAXSizeAttribute),
    CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(dimensions) == AXValueGetTypeID(),
    AXValueGetValue(position as! AXValue, .cgPoint, &origin),
    AXValueGetValue(dimensions as! AXValue, .cgSize, &size), size.width > 0, size.height > 0
  else { return nil }
  return CGRect(origin: origin, size: size)
}

guard AXIsProcessTrusted() else {
  print("The AX test runner needs Accessibility permission.")
  exit(1)
}
let args = CommandLine.arguments
guard args.count == 4, let pid = Int32(args[1]), pid > 0, args[2] != args[3] else {
  print("Expected a smoke application PID and two distinct emulator IDs.")
  exit(1)
}
let app = AXUIElementCreateApplication(pid)
// The first external AX request can precede publication of the app's native windows.
let deadline = ContinuousClock.now + .seconds(3)
var windows = [AXUIElement]()
repeat {
  let children = attribute(app, kAXChildrenAttribute) as? [AXUIElement] ?? []
  windows = children.filter { attribute($0, kAXRoleAttribute) as? String == kAXWindowRole }
  if !windows.isEmpty { break }
  Thread.sleep(forTimeInterval: 0.08)
} while ContinuousClock.now < deadline
guard !windows.isEmpty else {
  print(
    "FAIL the test application has no AXWindow in AXChildren. Check screen lock and Accessibility access."
  )
  exit(1)
}
guard let window = windows.first(where: { button($0, args[2]) != nil }),
  let first = button(window, args[2]), let second = button(window, args[3])
else {
  print("FAIL the same AXWindow must contain both device groups and their fixture buttons.")
  exit(1)
}
guard button(window) != nil else {
  print("FAIL the same AXWindow must retain the native Monitor toolbar.")
  exit(1)
}
guard let left = frame(first), let right = frame(second), !left.intersects(right),
  let bounds = frame(window), bounds.contains(left), bounds.contains(right)
else {
  print("FAIL distinct AX button coordinates within the Monitor window.")
  exit(1)
}
let navigation = navigationButtons(window)
let groups = attribute(window, kAXChildrenAttribute) as? [AXUIElement] ?? []
for serial in [args[2], args[3]] {
  guard
    let group = groups.first(where: {
      attribute($0, kAXIdentifierAttribute) as? String == "reinkit." + serial
    }),
    let screen = frame(group)
  else {
    print("FAIL missing screen frame", serial)
    exit(1)
  }
  let keys = navigation.filter { element in
    [kAXTitleAttribute, kAXDescriptionAttribute].contains {
      (attribute(element, $0) as? String)?.hasSuffix("Android · " + serial) == true
    }
  }
  let names = keys.compactMap {
    (attribute($0, kAXIdentifierAttribute) as? String)?.split(separator: ".").last
  }
  guard keys.count == 4, Set(names) == ["back", "home", "recents", "power"],
    keys.allSatisfy({ key in
      guard let rect = frame(key) else { return false }
      return rect.minY >= screen.maxY - 1 && rect.maxY <= screen.maxY + 26 && bounds.contains(rect)
        && rect.minX >= screen.minX - 1 && rect.maxX <= screen.maxX + 1
    })
  else {
    print("FAIL per-device navigation keys missing or detached from their screen", serial, names)
    exit(1)
  }
}
print("PASS external AX sees four navigation buttons below each device")
print("PASS external AX sees native toolbar and distinct Android screen coordinates")
let result = AXUIElementPerformAction(first, kAXPressAction as CFString)
guard result == .success else {
  print("FAIL external AXPress returned AXError", result.rawValue)
  exit(1)
}
print("PASS external AX client traversed both device groups and pressed one button")
