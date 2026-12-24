import CryptoKit
import XCTest

// Keep Xcode's undocumented foreground and process access in one place.
// No launch, activate or tap is needed to observe the app the user is looking at.
@MainActor private struct Foreground {
  let app: XCUIApplication
  let bundle: String
  let pid: Int

  static func current() throws -> Self {
    let system = XCUIDevice.shared.system
    guard system.responds(to: NSSelectorFromString("activeForegroundApplications")),
      let apps = system.value(forKey: "activeForegroundApplications") as? [XCUIApplication],
      let app = apps.first, app.responds(to: NSSelectorFromString("bundleID")),
      app.responds(to: NSSelectorFromString("processID")),
      let bundle = app.value(forKey: "bundleID") as? String, !bundle.isEmpty,
      let pid = app.value(forKey: "processID") as? Int, pid > 0
    else { throw Failure.unavailable }
    return Self(app: app, bundle: bundle, pid: pid)
  }
}

private enum Failure: String, Error {
  case unavailable = "FOREGROUND_UNAVAILABLE"
  case changed = "UI_CHANGED"
  case tooLarge = "TREE_TOO_LARGE"
  case stale = "STALE_OBSERVATION"
  case action = "INVALID_ACTION"
  case editor = "NO_FOCUSED_EDITOR"
  case invalid = "INVALID_TREE"
}

private struct Editor {
  let id: String
  let frame: CGRect
  let count: Int
}

@MainActor private func snapshot() throws -> (Foreground, Data, String, Editor?) {
  let before = try Foreground.current()
  let root: XCUIElementSnapshot
  if before.app.responds(to: #selector(XCUIElement.snapshot(parameters:))) {
    root = try before.app.snapshot(parameters: ["snapshotKeyHonorModalViews": false])
  } else {
    root = try before.app.snapshot()
  }
  let after = try Foreground.current()
  guard before.bundle == after.bundle, before.pid == after.pid else { throw Failure.changed }
  var editor: Editor?
  var count = 0
  func node(_ item: XCUIElementSnapshot, _ depth: Int, _ secure: Bool) throws -> [String: Any] {
    count += 1
    guard count <= 8000, depth <= 128 else { throw Failure.tooLarge }
    let frame = item.frame
    guard !frame.isInfinite, !frame.isNull else { throw Failure.invalid }
    let hide = secure || item.elementType == .secureTextField
    let keyboard = (item as? NSObject).flatMap { object in
      object.responds(to: NSSelectorFromString("hasKeyboardFocus"))
        ? object.value(forKey: "hasKeyboardFocus") as? Bool : nil
    }
    if !hide, item.isEnabled, keyboard ?? item.hasFocus,
      [.textField, .textView, .searchField].contains(item.elementType)
    {
      let value = item.value as? String ?? ""
      editor = Editor(
        id: item.identifier, frame: frame, count: value == item.placeholderValue ? 0 : value.count)
    }
    var result: [String: Any] = [
      "type": item.elementType.rawValue,
      "rect": ["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height],
      "enabled": item.isEnabled, "focused": keyboard ?? item.hasFocus, "selected": item.isSelected,
      "children": try item.children.map { try node($0, depth + 1, hide) },
    ]
    if !hide {
      result["label"] = item.label
      result["id"] = item.identifier
      if let value = item.value as? String { result["value"] = value }
      if let value = item.value as? NSNumber { result["value"] = value.stringValue }
    }
    return result
  }
  let tree = try node(root, 0, false)
  // Only compare in memory. Never send an input to a changed app, window or element.
  let signature = try JSONSerialization.data(
    withJSONObject: [before.pid, before.bundle, tree], options: [.sortedKeys])
  let scene = Data(SHA256.hash(data: signature)).base64EncodedString()
  let data = try JSONSerialization.data(withJSONObject: [
    "bundleId": before.bundle, "root": tree, "scene": scene,
  ])
  guard data.count <= 1024 * 1024 else { throw Failure.tooLarge }
  return (before, data, scene, editor)
}

private struct Command: Decodable {
  struct Point: Decodable { let x, y: Double }
  let type: String
  let scene: String?
  let appId: String?
  let x, y: Double?
  let start, end: Point?
  let durationMs, holdMs: Double?
  let text: String?
  let codec: String?
  let bitrate: Int32?
}

@MainActor private func execute(_ command: Command) throws -> Data {
  #if targetEnvironment(simulator)
    let lockButton = NSSelectorFromString("pressLockButton")
    // A locked simulator can have no readable application hierarchy. Hardware
    // input still binds to the current display and foreground process.
    if command.type == "buttons" || command.type == "input.power" {
      let frame = UIScreen.main.bounds
      let screen = "screen:\(frame.width):\(frame.height):\((try? Foreground.current().pid) ?? 0)"
      let available = XCUIDevice.shared.responds(to: lockButton)
      if command.type == "buttons" {
        return try JSONSerialization.data(withJSONObject: [
          "power": available, "width": Int(frame.width), "height": Int(frame.height),
          "scene": screen,
        ])
      }
      guard available, command.scene == screen else { throw Failure.stale }
      XCUIDevice.shared.perform(lockButton)
      return Data(#"{"dispatched":true}"#.utf8)
    }
    if command.type == "app.current" {
      return try JSONSerialization.data(withJSONObject: ["appId": Foreground.current().bundle])
    }
    if command.type.hasPrefix("app."), let id = command.appId {
      let target = XCUIApplication(bundleIdentifier: id)
      switch command.type {
      case "app.status":
        let state: String
        switch target.state {
        case .runningForeground: state = "foreground"
        case .runningBackground, .runningBackgroundSuspended: state = "background"
        case .notRunning: state = "stopped"
        default: state = "unknown"
        }
        return try JSONSerialization.data(withJSONObject: ["state": state])
      case "app.launch": target.activate()
      case "app.restart": target.launch()
      case "app.stop": target.terminate()
      default: throw Failure.action
      }
      return Data(#"{"dispatched":true}"#.utf8)
    }
  #endif
  let current: Foreground
  let editor: Editor?
  if command.type == "touchSurface" || command.scene?.hasPrefix("touch:") == true {
    // Coordinate input on a live stream depends on the foreground app and display,
    // not the order, animation or text of unrelated accessibility elements.
    current = try Foreground.current()
    let bounds = UIScreen.main.bounds
    let orientation = XCUIDevice.shared.orientation.rawValue
    let scene =
      "touch:\(current.pid):\(current.bundle):\(bounds.width):\(bounds.height):\(orientation)"
    if command.type == "touchSurface" {
      return try JSONSerialization.data(withJSONObject: [
        "width": Int(bounds.width), "height": Int(bounds.height), "scene": scene,
      ])
    }
    guard scene == command.scene else { throw Failure.stale }
    guard
      ["tap", "swipe", "input.longPress", "input.drag", "input.home", "input.recents"]
        .contains(command.type)
    else { throw Failure.action }
    editor = nil
  } else {
    let (app, tree, scene, field) = try snapshot()
    if command.type == "observe" { return tree }
    guard scene == command.scene else { throw Failure.stale }
    current = app
    editor = field
  }
  let app = current.app
  func coordinate(_ x: Double, _ y: Double) throws -> XCUICoordinate {
    let frame = app.frame
    guard frame.contains(CGPoint(x: x, y: y)) else { throw Failure.action }
    return app.coordinate(withNormalizedOffset: .zero).withOffset(
      CGVector(dx: x - frame.minX, dy: y - frame.minY))
  }
  let duration = (command.durationMs ?? 0) / 1000
  switch command.type {
  case "input.doubleTap":
    guard let x = command.x, let y = command.y else { throw Failure.action }
    try coordinate(x, y).doubleTap()
  case "tap", "input.longPress":
    guard let x = command.x, let y = command.y else { throw Failure.action }
    let target = try coordinate(x, y)
    if command.type == "tap" { target.tap() } else { target.press(forDuration: duration) }
  case "swipe", "input.drag":
    guard let a = command.start, let b = command.end, duration > 0 else { throw Failure.action }
    let speed = hypot(a.x - b.x, a.y - b.y) / duration
    try coordinate(a.x, a.y).press(
      forDuration: (command.holdMs ?? 0) / 1000,
      thenDragTo: coordinate(b.x, b.y), withVelocity: XCUIGestureVelocity(rawValue: max(1, speed)),
      thenHoldForDuration: 0)
  case "input.home": XCUIDevice.shared.press(.home)
  case "input.recents":
    let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1))
    let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
    edge.press(
      forDuration: 0.05, thenDragTo: middle, withVelocity: .fast, thenHoldForDuration: 0.65)
  case "input.replaceText", "input.clearText", "input.submit", "input.deleteBackward":
    guard app.keyboards.firstMatch.exists else { throw Failure.editor }
    if command.type == "input.deleteBackward" {
      app.typeText(XCUIKeyboardKey.delete.rawValue)
    } else if command.type == "input.submit" {
      app.typeText("\n")
    } else {
      // Command-A can be ignored by the simulator. Never append a replacement
      // unless the same focused field is empty after one bounded deletion.
      guard let editor, editor.count <= 128 else { throw Failure.action }
      if editor.count > 0 {
        app.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: editor.count))
        let (after, _, _, field) = try snapshot()
        guard current.pid == after.pid, current.bundle == after.bundle, let field,
          editor.id == field.id, editor.frame == field.frame, field.count == 0
        else { throw Failure.changed }
      }
      if let text = command.text { app.typeText(text) }
    }
  case "typeText":
    guard let text = command.text, !text.isEmpty, app.keyboards.firstMatch.exists else {
      throw Failure.editor
    }
    app.typeText(text)
  default: throw Failure.action
  }
  return Data(#"{"dispatched":true}"#.utf8)
}

private func readExactly(_ channel: FileHandle, _ size: Int) throws -> Data? {
  var result = Data()
  while result.count < size {
    guard let chunk = try channel.read(upToCount: size - result.count), !chunk.isEmpty else {
      return nil
    }
    result.append(chunk)
  }
  return result
}

private enum StartupFailure: Error {
  case environment, target, socket, connection, authentication
}

// The Simulator shares the Mac's loopback. The Mac has already bound this
// port before launching XCTest. On iPhone only usbmuxd can reach the listener.
private func openChannel(_ port: UInt16, _ token: String) throws -> FileHandle {
  let fd = socket(AF_INET, SOCK_STREAM, 0)
  guard fd >= 0 else { throw StartupFailure.socket }
  var address = sockaddr_in()
  address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
  address.sin_family = sa_family_t(AF_INET)
  address.sin_port = port.bigEndian
  address.sin_addr.s_addr = inet_addr("127.0.0.1")
  let length = socklen_t(address.sin_len)
  #if targetEnvironment(simulator)
    let result = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, length) }
    }
    guard result == 0 else {
      Darwin.close(fd)
      throw StartupFailure.connection
    }
    let client = fd
  #else
    defer { Darwin.close(fd) }
    let result = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, length) }
    }
    guard result == 0, listen(fd, 1) == 0 else { throw StartupFailure.socket }
    var listener = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
    guard poll(&listener, 1, 90000) > 0 else { throw StartupFailure.connection }
    let client = accept(fd, nil, nil)
    guard client >= 0 else { throw StartupFailure.connection }
  #endif
  let channel = FileHandle(fileDescriptor: client, closeOnDealloc: true)
  var timeout = timeval(tv_sec: 4, tv_usec: 0)
  setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
  let key = SymmetricKey(data: Data(token.utf8))
  let nonce = Data(UUID().uuidString.utf8)
  try channel.write(contentsOf: nonce)
  guard let proof = try readExactly(channel, 32),
    HMAC<SHA256>.isValidAuthenticationCode(proof, authenticating: nonce, using: key)
  else { throw StartupFailure.authentication }
  try channel.write(contentsOf: Data(HMAC<SHA256>.authenticationCode(for: proof, using: key)))
  timeout.tv_sec = 0
  setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
  return channel
}

// The runner capture path works on a physical display without recording the
// Mac desktop or writing an image to disk. Keep at most one frame in flight.
@MainActor private final class RunnerVideo {
  var encoder: RKEncoder?
  var width = 0
  var height = 0
  func frame(_ command: Command) throws -> Data {
    guard let image = XCUIScreen.main.screenshot().image.cgImage else { throw Failure.unavailable }
    if command.type == "video.start" || width != image.width || height != image.height {
      width = image.width
      height = image.height
      encoder = RKEncoder(
        width: Int32(width), height: Int32(height), hevc: command.codec == "hvc1", fps: 6,
        bitrate: command.bitrate ?? 4_000_000)
    }
    guard let packet = encoder?.encode(image) else { throw Failure.unavailable }
    var reply = Data()
    for n in [width, height] {
      withUnsafeBytes(of: UInt32(n).bigEndian) { reply.append(contentsOf: $0) }
    }
    reply.append(packet)
    return reply
  }
}

final class Observer: XCTestCase {
  private var channelReady = false
  private var actionFailed = false
  override func record(_ issue: XCTIssue) {
    // Before the handshake there is no caller to receive an error receipt.
    guard channelReady else { return super.record(issue) }
    // XCTest reports interaction failures through the test case instead of throwing.
    // Send an uncertain receipt; do not persist screenshots, labels or typed text.
    actionFailed = true
  }
  func testObserve() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let token = env["REINKIT_NONCE"], let port = UInt16(env["REINKIT_PORT"] ?? ""),
      port > 0
    else { throw StartupFailure.environment }
    #if targetEnvironment(simulator)
      guard let udid = env["SIMULATOR_UDID"], udid == env["REINKIT_UDID"] else {
        throw StartupFailure.target
      }
    #else
      guard port >= 49152 else { throw StartupFailure.environment }
    #endif
    let channel = try openChannel(port, token)
    channelReady = true
    defer { try? channel.close() }
    var video: RunnerVideo?
    while let prefix = try readExactly(channel, 4) {
      let count = prefix.reduce(0) { ($0 << 8) | Int($1) }
      guard count > 0, count <= 65536, let request = try readExactly(channel, count) else { return }
      actionFailed = false
      var reply: Data
      var binary = false
      do {
        let command = try JSONDecoder().decode(Command.self, from: request)
        switch command.type {
        case "screenshot":
          reply = await MainActor.run { XCUIScreen.main.screenshot().pngRepresentation }
          guard !reply.isEmpty, reply.count <= 8 * 1024 * 1024 else { throw Failure.unavailable }
          binary = true
        case "video.stop":
          video = nil
          reply = Data("{}".utf8)
        case "video.start", "video.frame":
          if command.type == "video.start" { video = await RunnerVideo() }
          guard let video else { throw Failure.unavailable }
          reply = try await video.frame(command)
          binary = true
        default:
          reply = try await execute(command)
        }
        if actionFailed {
          binary = false
          reply = Data(#"{"error":"XCTEST_FAILED"}"#.utf8)
        }
      } catch {
        let code = (error as? Failure) ?? .invalid
        reply = try JSONSerialization.data(withJSONObject: ["error": code.rawValue])
      }
      let size = UInt32(reply.count) | (binary ? 0x8000_0000 : 0)
      try channel.write(contentsOf: withUnsafeBytes(of: size.bigEndian) { Data($0) })
      try channel.write(contentsOf: reply)
    }
  }
}
