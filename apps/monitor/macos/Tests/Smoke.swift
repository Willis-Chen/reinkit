import AppKit
import CoreImage
import SwiftUI
import VideoToolbox

private struct Failure: Error {
  let reason: String
}

@MainActor
private func waitFor(_ label: String, seconds: Int = 18, _ ready: () -> Bool) async throws {
  for _ in 0..<(seconds * 10) {
    if ready() { return }
    try await Task.sleep(for: .milliseconds(100))
  }
  throw Failure(reason: label)
}

// A live renderer may not expose its pixel buffer. Decode the same IDR separately in the
// smoke build and always require the real window's layer to become ready as well.
func decodeTestFrame(_ sample: CMSampleBuffer, _ format: CMVideoFormatDescription) throws
  -> CVPixelBuffer
{
  var decoder: VTDecompressionSession?
  let status = VTDecompressionSessionCreate(
    allocator: nil, formatDescription: format,
    decoderSpecification: nil, imageBufferAttributes: nil, outputCallback: nil,
    decompressionSessionOut: &decoder)
  guard status == noErr, let decoder else { throw Failure(reason: "test decoder creation") }
  defer { VTDecompressionSessionInvalidate(decoder) }
  var image: CVPixelBuffer?
  let result = VTDecompressionSessionDecodeFrame(
    decoder, sampleBuffer: sample, flags: [], infoFlagsOut: nil
  ) {
    error, _, pixels, _, _ in
    if error == noErr { image = pixels }
  }
  guard result == noErr, let image else { throw Failure(reason: "test keyframe decode") }
  return image
}

@MainActor
private func checkDisplay(_ monitor: Monitor, _ serial: String, _ quality: Quality, _ codec: String)
  async throws
{
  try await waitFor("display") { monitor.phase == .live || monitor.phase == .idle }
  guard monitor.phase == .live, monitor.selected == serial, monitor.quality == quality,
    monitor.codec == codec, monitor.screen.window?.isVisible == true,
    monitor.screen.bounds.width > 0,
    monitor.screen.display.isReadyForDisplay,
    let pixels = monitor.screen.display.sampleBufferRenderer.displayedPixelBuffer()
      ?? monitor.screen.testFrame
  else { throw Failure(reason: "visible video and requested settings") }
  let input = CIImage(cvPixelBuffer: pixels)
  let w = Int(input.extent.width)
  let h = Int(input.extent.height)
  let thumb = input.transformed(by: .init(scaleX: 64 / CGFloat(w), y: 64 / CGFloat(h)))
  var values = [UInt8](repeating: 0, count: 64 * 64)
  CIContext().render(
    thumb, toBitmap: &values, rowBytes: 64, bounds: CGRect(x: 0, y: 0, width: 64, height: 64),
    format: .L8, colorSpace: CGColorSpaceCreateDeviceGray())
  let levels = Set(values).count
  guard levels >= 4, monitor.resolution == "\(w) × \(h)" else {
    throw Failure(reason: "contrast or dimensions")
  }
  print("Displayed", serial, quality.rawValue, codec, w, h, "luma levels", levels)
}

@MainActor
private func exerciseInput(_ monitor: Monitor, button: CGPoint) async throws {
  let screen = monitor.screen
  guard let window = screen.window else { throw Failure(reason: "no window") }
  if !window.isKeyWindow {
    window.makeKeyAndOrderFront(nil)
    NSApp.activate()
  }
  try await waitFor("active Android input window") {
    window.isKeyWindow && screen.interactive && screen.window === window
  }
  let image = screen.picture
  func location(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
    screen.convert(
      CGPoint(x: image.minX + image.width * x, y: image.maxY - image.height * y), to: nil)
  }
  func mouse(_ kind: NSEvent.EventType, _ x: CGFloat, _ y: CGFloat) throws {
    guard
      let event = NSEvent.mouseEvent(
        with: kind, location: location(x, y), modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
        context: nil, eventNumber: 1, clickCount: 1, pressure: 1)
    else { throw Failure(reason: "mouse event") }
    window.sendEvent(event)
  }
  func confirmed(_ count: Int) async throws {
    try await waitFor("input #\(count)", seconds: 4) {
      monitor.completedInputs >= count || monitor.inputError != nil
    }
    guard monitor.inputError == nil else { throw Failure(reason: "input rejected") }
  }
  // The same point must be inert in view-only mode. Letterboxing must also be inert.
  monitor.touchEnabled = false
  try mouse(.leftMouseDown, button.x, button.y)
  try mouse(.leftMouseUp, button.x, button.y)
  monitor.touchEnabled = true
  if image.minX > image.width * 0.05 {
    try mouse(.leftMouseDown, -0.04, 0.5)
    try mouse(.leftMouseUp, -0.04, 0.5)
  }
  try mouse(.leftMouseDown, button.x, button.y)
  try await Task.sleep(for: .milliseconds(65))
  try mouse(.leftMouseUp, button.x, button.y)
  try await confirmed(1)
  try mouse(.leftMouseDown, 0.5, 0.82)
  for i in 1...14 {
    try await Task.sleep(for: .milliseconds(16))
    try mouse(.leftMouseDragged, 0.5, 0.82 - 0.02 * CGFloat(i))
  }
  try mouse(.leftMouseUp, 0.5, 0.54)
  try await confirmed(2)
  guard
    let cg = CGEvent(
      scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: -2, wheel2: 0, wheel3: 0)
  else { throw Failure(reason: "wheel event") }
  let point = location(0.5, 0.7)
  cg.location = CGPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).height - point.y)
  guard let wheel = NSEvent(cgEvent: cg) else { throw Failure(reason: "wheel bridge") }
  screen.scrollWheel(with: wheel)
  try await confirmed(3)
  print("PASS native click, drag, scroll and control acknowledgements")
}

@MainActor
private func exerciseMCP(_ fleet: Fleet, _ targets: [String]) async throws {
  fleet.mcp.selection = Set(targets)
  fleet.mcp.start()
  try await waitFor("MCP launch") { fleet.mcp.state == .serving }
  print("MCP ready")
  let verified = await Task.detached { readLine() == "verified" }.value
  guard verified else { throw Failure(reason: "MCP client failed") }
  fleet.mcp.stop()
  try await waitFor("MCP stop") { fleet.mcp.state == .stopped }
  guard fleet.liveCount == targets.count else { throw Failure(reason: "lost streams") }
  print("PASS MCP start and stop alongside playback", targets.count)
}

// Exercise the actual AppKit objects without dispatching any input to a device.
@MainActor
private func checkPendingPress() throws {
  let screen = TouchSurface()
  screen.stream = "s"
  screen.interactive = true
  guard !screen.group.wantsTree else { throw Failure(reason: "idle AX requested a tree") }
  _ = screen.group.accessibilityChildren()
  guard screen.group.wantsTree else { throw Failure(reason: "missing AX demand") }
  screen.group.deviceLabel = "Android · local"
  screen.group.setAccessibilityIdentifier("reinkit.local")
  let payload = """
    {"type":"tree","observationId":"o","width":100,"height":200,"nodes":[
      {"name":"More","role":"button","ref":"a","bounds":[0,0,50,50],
       "enabled":true,"clickable":true,"focused":false,"checked":false,"selected":false}
    ]}
    """
  let event = try JSONDecoder().decode(Event.self, from: Data(payload.utf8))
  screen.updateTree(event)
  var presses = 0
  screen.onPress = { _, _, _ in
    presses += 1
    return true
  }
  guard let button = screen.elements["a"], button.accessibilityPerformPress() else {
    throw Failure(reason: "missing actionable control")
  }
  screen.updateTree(event)
  guard screen.elements.isEmpty, screen.group.status == .submitted,
    !button.accessibilityPerformPress(), presses == 1
  else { throw Failure(reason: "old press or late tree accepted") }
  screen.clearTree(.unconfirmed)
  screen.updateTree(event, unconfirmed: true)
  guard screen.group.status == .unconfirmed, screen.elements["a"] !== button,
    !button.accessibilityPerformPress()
  else { throw Failure(reason: "uncertain input or stale AX identity lost") }
  screen.clearTree()
  screen.updateTree(event)
  guard screen.group.accessibilityLabel() == "Android · local", screen.elements["a"] != nil
  else { throw Failure(reason: "device group did not recover") }
  print("PASS pending AX press, late tree, uncertain acknowledgement and recovery")
}

@MainActor
private func verifyReadOnlyTree(_ tile: Monitor) async throws {
  guard tile.touchEnabled, tile.screen.interactive, tile.screen.highlight == nil,
    let window = tile.screen.window, let fleet = tile.fleet
  else { throw Failure(reason: "touch defaults") }
  tile.touchEnabled = false
  defer { tile.touchEnabled = true }
  try await waitFor("automatic AX subtree before manual inspection") {
    _ = tile.screen.group.accessibilityChildren()
    return !tile.screen.elements.isEmpty
      && (window.accessibilityChildren() ?? []).contains {
        $0 as? DeviceGroup === tile.screen.group
      }
  }
  let originalPicture = tile.screen.convert(tile.screen.picture, to: nil)
  fleet.showsTree = true
  try await waitFor("manual tree") { !tile.treePending }
  guard tile.treeObservation == nil, let row = tile.tree.first(where: { $0.depth > 0 }),
    let ax = tile.screen.elements[row.id], !ax.accessibilityPerformPress()
  else { throw Failure(reason: "manual node or read-only AX") }
  tile.selectedNode = row
  guard tile.screen.highlight == nil else { throw Failure(reason: "unexpected highlight") }
  tile.highlighted = true
  guard let area = tile.screen.highlight, area == ax.area,
    window.convertToScreen(tile.screen.convert(tile.screen.pictureRect(area), to: nil))
      == ax.accessibilityFrame()
  else { throw Failure(reason: "outline and AX frame differ") }
  tile.highlighted = false
  fleet.showsTree = false
  guard tile.tree.isEmpty, tile.screen.highlight == nil && tile.selectedNode == nil else {
    throw Failure(reason: "stale outline")
  }
  // Closing the inspector reflows the wall. A geometry change during the
  // next press correctly cancels that contact, so wait before mapping input.
  var previous: CGRect?
  try await waitFor("restored layout after tree inspection", seconds: 4) {
    let current = tile.screen.convert(tile.screen.picture, to: nil)
    defer { previous = current }
    return current == originalPicture && previous == current
  }
  print(
    "PASS read-only automatic AX, manual query and aligned optional highlight",
    tile.device.platform.title)
}

@MainActor
private func checkIOSTree(_ tile: Monitor) async throws {
  guard tile.isIOS, tile.touchSupported, tile.screen.interactive == tile.touchEnabled,
    !tile.listening,
    !tile.micSupported, !tile.micEnabled
  else { throw Failure(reason: "iOS control or audio defaults") }
  tile.readTree()
  try await waitFor("iOS tree") { !tile.treePending }
  guard tile.treeError == nil, tile.tree.count > 1, tile.tree.first?.role == "Application"
  else { throw Failure(reason: tile.treeError ?? "invalid iOS tree") }
  guard !tile.screen.elements.isEmpty else { throw Failure(reason: "missing iOS AX nodes") }
  print("PASS iOS tree", tile.tree.count, "nodes")
}

// Keep the click tied to the rendered control, independent of label width,
// system font, screen size and the transient observation identifier.
struct InspectorPressAnchor: NSViewRepresentable {
  let ref: String
  func makeNSView(context: Context) -> NSView { NSView() }
  func updateNSView(_ view: NSView, context: Context) {
    view.identifier = NSUserInterfaceItemIdentifier(ref)
  }
}

@MainActor
private func pressInspectorButton(_ tile: Monitor, ref: String) async throws {
  func anchor(_ view: NSView) -> NSView? {
    if view.identifier?.rawValue == ref { return view }
    for child in view.subviews {
      if let target = anchor(child) { return target }
    }
    return nil
  }
  let inspector = TreeInspector(model: tile, close: {}).frame(height: 560)
  let panel = NSPanel(contentViewController: NSHostingController(rootView: inspector))
  panel.animationBehavior = .none
  panel.center()
  panel.makeKeyAndOrderFront(nil)
  defer {
    panel.orderOut(nil)
    panel.contentViewController = nil
  }
  guard let content = panel.contentView else { throw Failure(reason: "iOS inspector") }
  var last = CGRect.zero
  try await waitFor("iOS inspector button", seconds: 3) {
    content.layoutSubtreeIfNeeded()
    guard panel.isVisible, let target = anchor(content), !target.bounds.isEmpty,
      target.visibleRect.contains(target.bounds)
    else { return false }
    let rect = target.convert(target.bounds, to: nil)
    defer { last = rect }
    return rect == last
  }
  let point = CGPoint(x: last.midX, y: last.midY)
  func mouse(_ kind: NSEvent.EventType) throws -> NSEvent {
    guard
      let event = NSEvent.mouseEvent(
        with: kind, location: point, modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber,
        context: nil, eventNumber: 1, clickCount: 1, pressure: kind == .leftMouseDown ? 1 : 0)
    else { throw Failure(reason: "inspector mouse event") }
    return event
  }
  // AppKit controls track mouse-up synchronously inside mouseDown.
  let down = try mouse(.leftMouseDown)
  NSApp.postEvent(try mouse(.leftMouseUp), atStart: true)
  panel.sendEvent(down)
  try await waitFor("iOS inspector click", seconds: 3) {
    tile.treeObservation == nil && tile.treeError == nil
  }
}

@MainActor
private func exerciseIOS(_ tile: Monitor) async throws {
  let screen = tile.screen
  guard let window = screen.window else { throw Failure(reason: "window") }
  func mouse(_ kind: NSEvent.EventType, _ y: CGFloat) throws {
    let point = screen.convert(
      CGPoint(x: screen.picture.midX, y: screen.picture.maxY - y * screen.picture.height), to: nil)
    guard
      let event = NSEvent.mouseEvent(
        with: kind, location: point, modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
        context: nil, eventNumber: 1, clickCount: 1, pressure: 1)
    else { throw Failure(reason: "mouse event") }
    window.sendEvent(event)
  }
  func confirmed(_ count: Int, _ result: String) async throws {
    try await waitFor("iOS input receipt \(count)") {
      tile.completedInputs == count || tile.inputError != nil
    }
    guard tile.inputError == nil else { throw Failure(reason: "iOS rejected input") }
    try await checkIOSTree(tile)
    guard tile.tree.contains(where: { $0.name == result }) else {
      throw Failure(reason: "iOS gesture did not change fixture")
    }
  }
  guard let oldRef = tile.tree.first(where: { $0.name == "ReinKit button" })?.ref,
    tile.tree.first?.ref == nil
  else {
    throw Failure(reason: "wrong input fixture")
  }
  tile.touchEnabled = false
  tile.pressNode(oldRef)
  try mouse(.leftMouseDown, 0.25)
  try mouse(.leftMouseUp, 0.25)
  tile.touchEnabled = true
  try mouse(.leftMouseDown, 0.25)
  try mouse(.leftMouseUp, 0.25)
  try await confirmed(1, "Tap 1")
  try mouse(.leftMouseDown, 0.79)
  try mouse(.leftMouseDragged, 0.66)
  try mouse(.leftMouseUp, 0.37)
  try await confirmed(2, "Up")
  try mouse(.leftMouseDown, 0.4)
  try await Task.sleep(for: .milliseconds(700))
  try mouse(.leftMouseUp, 0.4)
  try await confirmed(3, "Held")
  guard let button = tile.tree.first(where: { $0.name == "ReinKit button" })?.ref,
    oldRef != button
  else { throw Failure(reason: "missing fresh iOS node") }
  tile.pressNode(oldRef)
  try await pressInspectorButton(tile, ref: button)
  tile.pressNode(button)
  try await confirmed(4, "Tap 2")
  print("PASS iOS view-only toggle, click, swipe, long press, node press and stale ref rejection")
}

@MainActor
private func verifyAutoStart(_ fleet: Fleet, _ serial: String) async throws {
  try await waitFor("device list") { !fleet.refreshing }
  let matches = fleet.online.filter { $0.id == serial }
  guard matches.count == 1, let device = matches.first, device.platform == .ios,
    device.needsRuntime == true, let name = device.model, device.title.contains(name),
    device.label.hasPrefix("iOS · "), device.label.hasSuffix(device.identifier)
  else { throw Failure(reason: "expected one named simulator without a runtime") }
  let start = ContinuousClock.now
  fleet.add(serial)
  guard let tile = fleet.selected else { throw Failure(reason: "missing simulator") }
  try await waitFor("automatic Runner startup", seconds: 215) {
    tile.phase == .live || tile.phase == .idle
  }
  try await checkDisplay(tile, serial, .medium, "avc1")
  print("PASS automatic startup to display", start.duration(to: .now))
  try await verifyReadOnlyTree(tile)
  try await checkIOSTree(tile)
  try await exerciseIOS(tile)
  fleet.refresh()
  try await waitFor("single ready runtime") {
    let ready = fleet.devices.filter { $0.id == serial }
    return ready.count == 1 && ready.first?.needsRuntime != true
  }
  fleet.remove(tile)
  try await waitFor("idle simulator is selectable again") {
    fleet.online.contains { $0.id == serial && $0.needsRuntime == true }
  }
  print("PASS selected simulator, verified tap, idle shutdown and rediscovery")
}

@MainActor
private func verifyIOS(_ fleet: Fleet, _ serial: String) async throws {
  try await waitFor("device list") { !fleet.refreshing }
  fleet.add(serial)
  guard let tile = fleet.selected else { throw Failure(reason: "missing iOS simulator") }
  try await checkDisplay(tile, serial, .medium, "avc1")
  try await verifyReadOnlyTree(tile)
  try await checkIOSTree(tile)
  guard let old = tile.tree.first(where: { $0.name == "ReinKit button" })?.ref,
    tile.treeObservation != nil
  else { throw Failure(reason: "missing actionable node") }
  try await waitFor("iOS snapshot expiration", seconds: 7) { tile.treeObservation == nil }
  guard tile.treeError != nil, !tile.tree.isEmpty else {
    throw Failure(reason: "expired tree should remain readable")
  }
  tile.pressNode(old)
  try await checkIOSTree(tile)
  print("PASS expired iOS snapshot retains rows but cannot issue a press")
  try await exerciseIOS(tile)
  try await exerciseMCP(fleet, [serial])
  try await checkIOSTree(tile)
  guard tile.tree.contains(where: { $0.name == "Tap 3" }) else {
    throw Failure(reason: "MCP failed to activate iOS button exactly once")
  }
  for (quality, codec) in [(Quality.low, "avc1"), (.ultra, "avc1"), (.medium, "hvc1")] {
    tile.configure(quality, codec)
    try await checkDisplay(tile, serial, quality, codec)
    guard tile.tree.isEmpty && !tile.treePending else { throw Failure(reason: "stale snapshot") }
  }
  fleet.showsTree = true
  try await waitFor("visible inspector query") { !tile.tree.isEmpty }
  let previous = tile.tree.first?.id
  tile.configure(.medium, "avc1")
  try await checkDisplay(tile, serial, .medium, "avc1")
  try await waitFor("visible inspector refresh after stream change") {
    !tile.tree.isEmpty && tile.tree.first?.id != previous
  }
  fleet.showsTree = false
  try await checkIOSTree(tile)
  fleet.remove(tile)
  fleet.add(serial, quality: .high)
  guard let fresh = fleet.selected, fresh !== tile else { throw Failure(reason: "reconnect") }
  try await checkDisplay(fresh, serial, .high, "avc1")
  try await checkIOSTree(fresh)
  print("PASS iOS playback, quality, codec, stop and reconnect")
}

@MainActor
private func verifyMixed(_ fleet: Fleet, _ serials: [String], input: Bool) async throws {
  try await verifyWall(fleet, serials, layoutOnly: true)
  let android = fleet.tiles.dropLast()
  guard let first = android.first, let apple = fleet.tiles.last, apple.isIOS,
    apple.screen.group.deviceLabel == apple.device.label,
    apple.device.label.hasPrefix("iOS · "), apple.device.label.hasSuffix(apple.device.identifier),
    android.allSatisfy({ tile in
      tile.device.platform == .android && tile.screen.interactive
    })
  else { throw Failure(reason: "mixed device labels or permissions") }
  fleet.setBroadcast(true)
  guard !fleet.broadcast else { throw Failure(reason: "mixed broadcast") }
  let streams = fleet.tiles.map { $0.screen.stream }
  let samples = fleet.tiles.map { $0.screen.samples }
  fleet.select(apple)
  try await verifyReadOnlyTree(apple)
  if !input { apple.touchEnabled = false }
  try await checkIOSTree(apple)
  try await waitFor("Android and iOS accessibility trees and continuing streams") {
    for tile in fleet.tiles { _ = tile.screen.group.accessibilityChildren() }
    return !apple.screen.elements.isEmpty
      && android.allSatisfy { $0.screen.observation != nil && !$0.screen.elements.isEmpty }
      && zip(fleet.tiles, samples).allSatisfy { $0.screen.samples > $1 }
  }
  guard android.allSatisfy({ $0.screen.group.accessibilityLabel() == "Android · " + $0.selected })
  else { throw Failure(reason: "Android device labels after AX refresh") }
  print("PASS platform labels", fleet.tiles.map { $0.device.label })
  guard android.allSatisfy({ $0.tree.isEmpty }), fleet.tiles.map({ $0.screen.stream }) == streams
  else {
    throw Failure(reason: "cross-device observation or replaced stream")
  }
  print(
    "PASS simultaneous Android AX", android.map { $0.screen.elements.count }, "iOS",
    apple.tree.count, "all streams advancing")
  if input {
    guard let old = apple.tree.first(where: { $0.name == "ReinKit button" })?.ref else {
      throw Failure(reason: "missing mixed wall fixture")
    }
    fleet.select(first)
    fleet.select(apple)
    guard apple.tree.isEmpty && apple.treeObservation == nil else {
      throw Failure(reason: "iOS node survived a device switch")
    }
    apple.readTree()
    fleet.select(first)
    fleet.select(apple)
    guard !apple.treePending else { throw Failure(reason: "old iOS read still pending") }
    try await checkIOSTree(apple)
    apple.pressNode(old)
    print("PASS iOS selection invalidates both completed and in-flight snapshots")
    try await exerciseIOS(apple)
    guard android.allSatisfy({ $0.completedInputs == 0 && $0.inputError == nil }),
      fleet.tiles.map({ $0.screen.stream }) == streams
    else { throw Failure(reason: "mixed input escaped iOS tile") }
    print("PASS iOS input on mixed wall, no Android input receipts or stream replacement")
  }
  let ios = apple.selected
  apple.configure(.medium, "hvc1")
  try await checkDisplay(apple, ios, .medium, "hvc1")
  fleet.remove(apple)
  fleet.add(ios, quality: .low)
  guard let fresh = fleet.selected, fresh !== apple else { throw Failure(reason: "iOS reconnect") }
  try await checkDisplay(fresh, ios, .low, "avc1")
  try await checkIOSTree(fresh)
  for tile in android { try await checkDisplay(tile, tile.selected, .low, "avc1") }
  guard android.map({ $0.screen.stream }) == Array(streams.dropLast()) else {
    throw Failure(reason: "iOS reconnect affected Android")
  }
  let iosStream = fresh.screen.stream
  fleet.remove(first)
  fleet.add(first.selected, quality: .low)
  guard let peer = fleet.selected, peer !== first else {
    throw Failure(reason: "Android reconnect")
  }
  try await checkDisplay(peer, first.selected, .low, "avc1")
  try await checkDisplay(fresh, ios, .low, "avc1")
  guard fresh.screen.stream == iosStream, fleet.liveCount == serials.count, !fleet.canBroadcast
  else {
    throw Failure(reason: "Android reconnect affected iOS")
  }
  print("PASS mixed wall, independent reconnects and no group control")
}

@MainActor
func smoke(_ fleet: Fleet) async {
  setbuf(stdout, nil)
  let args = CommandLine.arguments
  var result: Int32 = 1
  do {
    try checkPacketMemory()
    try checkPendingPress()
    if args.count == 6 && args[1] == "--web-only", let x = Double(args[4]), let y = Double(args[5])
    {
      try await verifyWeb(fleet, args[2], args[3], CGPoint(x: x, y: y))
    } else if args.count >= 4 && args[1] == "--mixed" {
      try await verifyMixed(
        fleet, args.dropFirst(2).filter { $0 != "--ios-input" }, input: args.contains("--ios-input")
      )
    } else if args.count == 3 && args[2] == "--ios-auto" {
      try await verifyAutoStart(fleet, args[1])
    } else if args.count == 3 && args[2] == "--ios" {
      try await verifyIOS(fleet, args[1])
    } else if args.dropFirst().first == "--wall" {
      let serials = args.dropFirst(2).filter { !$0.hasPrefix("--") }
      try await verifyWall(fleet, serials, layoutOnly: args.contains("--layout-only"))
      if args.contains("--mcp") { try await exerciseMCP(fleet, serials) }
      if args.contains("--host-probe") { try await verifyHostCycles(fleet, serials) }
    } else {
      guard args.count >= 3 else { throw Failure(reason: "missing emulator IDs") }
      let first = args[1]
      let second = args[2]
      try await waitFor("device list") { !fleet.refreshing }
      guard
        [first, second].allSatisfy({ serial in
          fleet.devices.contains { $0.id == serial && $0.available }
        })
      else { throw Failure(reason: "target not found") }
      fleet.add(first)
      guard let monitor = fleet.selected else { throw Failure(reason: "first tile") }
      fleet.add(second, quality: .low, focus: false)
      guard let peer = fleet.tiles.last, peer !== monitor else {
        throw Failure(reason: "second tile")
      }
      try await checkDisplay(peer, second, .low, "avc1")
      try await checkDisplay(monitor, first, .medium, "avc1")
      let streams = [monitor.screen.stream, peer.screen.stream]
      fleet.freeLayout = true
      fleet.arrange(.equalHeight)
      try await waitFor("equal height action") {
        abs(peer.screen.picture.height - monitor.screen.picture.height) < 2
      }
      fleet.freeLayout = false
      fleet.moveToFront(peer)
      try await waitFor("live swap") {
        fleet.selected === peer
          && peer.screen.group.accessibilityFrame().minX
            < monitor.screen.group.accessibilityFrame().minX
      }
      fleet.moveToFront(monitor)
      try await waitFor("restore compact layout") {
        monitor.screen.group.accessibilityFrame().minX < peer.screen.group.accessibilityFrame().minX
      }
      guard streams == [monitor.screen.stream, peer.screen.stream] else {
        throw Failure(reason: "reordering restarted playback")
      }
      print("PASS live position swap and layout toggle preserved both streams")
      try await waitFor("continuing stream", seconds: 6) {
        monitor.fps != "—" && monitor.fps != "0.0"
      }
      guard !monitor.listening, monitor.speaker == nil, !monitor.micEnabled, !monitor.micPending
      else { throw Failure(reason: "audio default") }
      monitor.configure(.low, "avc1")
      try await checkDisplay(monitor, first, .low, "avc1")
      monitor.configure(.ultra, "avc1")
      if args.contains("--expect-ultra-rejection") {
        try await checkDisplay(monitor, first, .low, "avc1")
        guard monitor.warning != nil else { throw Failure(reason: "missing fallback notification") }
        print("PASS unsupported ultra restored low")
      } else {
        try await checkDisplay(monitor, first, .ultra, "avc1")
      }
      if args.contains("--hevc") {
        monitor.configure(.medium, "hvc1")
        try await checkDisplay(monitor, first, .medium, "hvc1")
      }
      try await verifyReadOnlyTree(monitor)
      guard peer.screen.interactive else { throw Failure(reason: "default peer touch") }
      if args.contains("--input"), let x = Double(args[args.count - 2]),
        let y = Double(args[args.count - 1])
      {
        try await exerciseInput(monitor, button: CGPoint(x: x, y: y))
      }
      if args.contains("--input") {
        try await exerciseWall(fleet, monitor, peer, external: args.contains("--ax"))
      }
      if args.contains("--mcp") {
        try await exerciseMCP(fleet, [first, second])
      }
      let oldPeer = peer.screen.elements.values.first {
        $0.accessibilityLabel() == "ReinKit button"
      }
      fleet.select(monitor, enlarge: true)
      try await waitFor("detail") {
        peer.screen.elements.isEmpty && !peer.visible && !fleet.broadcast
      }
      guard let window = monitor.screen.window,
        let groups = window.accessibilityChildren()?.compactMap({ $0 as? DeviceGroup }),
        groups.count == 1, groups.first === monitor.screen.group,
        oldPeer?.accessibilityPerformPress() != true
      else { throw Failure(reason: "inactive AX group or stale press in detail") }
      print("PASS detail exposes only one AX group")
      try await checkDisplay(monitor, first, monitor.quality, monitor.codec)
      if args.contains("--audio") {
        monitor.target = "dev.reinkit.companion"
        monitor.listen(true)
        print("Confirm playback capture on the first dedicated emulator")
        try await waitFor("PCM output", seconds: 120) {
          (monitor.speaker?.rendered ?? 0) >= 15 || !monitor.listening
        }
        guard let speaker = monitor.speaker, speaker.rendered >= 15 else {
          throw Failure(reason: "audio playback")
        }
        print("PCM rendered", speaker.rendered, "buffers")
        try await waitFor("non-silent PCM", seconds: 60) { speaker.peak > 0.05 }
        print("PCM signal peak", speaker.peak)
      }
      monitor.configure(.high, "avc1")
      try await checkDisplay(monitor, first, .high, "avc1")
      if args.contains("--audio"), !monitor.listening || monitor.speaker == nil {
        throw Failure(reason: "audio continuity during configuration")
      }
      fleet.select(peer)
      guard !monitor.listening, monitor.speaker == nil, !monitor.micEnabled, !monitor.micPending
      else { throw Failure(reason: "audio reset") }
      fleet.showGrid()
      try await checkDisplay(peer, second, .low, "avc1")
      fleet.remove(monitor)
      fleet.add(first, quality: .high)
      guard let fresh = fleet.selected, fresh !== monitor else {
        throw Failure(reason: "reconnect")
      }
      try await checkDisplay(fresh, first, .high, "avc1")
      try await checkDisplay(peer, second, .low, "avc1")
      if args.contains("--input") {
        fleet.setBroadcast(true)
        guard fleet.broadcast && fleet.selected === fresh && peer.keys.contains("power") else {
          throw Failure(reason: "expected active group and per-tile keys")
        }
        let before = peer.completedInputs
        peer.navigate("home")
        try await waitFor("unselected tile Home") { peer.completedInputs == before + 1 }
        guard fleet.selected === fresh && fresh.completedInputs == 0 && fleet.broadcast else {
          throw Failure(reason: "system key switched focus or targeted another device")
        }
        print("PASS unselected tile Home addressed only its own stream during group control")
      }
      print("PASS concurrent streams, detail, grid, independent reconnect")
      print("PASS device selection, playback, configuration, switch, stop and reconnect")
    }
    result = 0
  } catch {
    print("FAIL", error, fleet.tiles.map { $0.warning ?? $0.inputError ?? $0.audioStatus })
  }
  fleet.onExit = { exit(result) }
  fleet.shutdown()
  if !fleet.running { exit(result) }
}

@MainActor
private func fixtureButtons(_ root: Any, depth: Int = 0) -> [DeviceElement] {
  guard depth < 64, let node = root as? NSAccessibilityProtocol else { return [] }
  if let item = root as? DeviceElement, item.accessibilityLabel() == "ReinKit button" {
    return [item]
  }
  return (node.accessibilityChildren() ?? []).flatMap { fixtureButtons($0, depth: depth + 1) }
}

@MainActor
private func exerciseWall(_ fleet: Fleet, _ first: Monitor, _ second: Monitor, external: Bool)
  async throws
{
  func button(_ tile: Monitor) -> DeviceElement? {
    _ = tile.screen.group.accessibilityChildren()
    return tile.screen.elements.values.first { $0.accessibilityLabel() == "ReinKit button" }
  }
  try await waitFor("two accessibility subtrees") { button(first) != nil && button(second) != nil }
  guard let item = button(first), let peer = button(second), item.accessibilityRole() == .button,
    item.accessibilityIdentifier() != peer.accessibilityIdentifier(),
    !item.accessibilityFrame().isEmpty,
    !item.accessibilityFrame().intersects(peer.accessibilityFrame())
  else { throw Failure(reason: "AX bounds or identity") }
  guard let window = first.screen.window else { throw Failure(reason: "AX window") }
  let buttons = fixtureButtons(window)
  guard buttons.count == 2, buttons.contains(where: { $0 === item }),
    buttons.contains(where: { $0 === peer }),
    first.screen.group.accessibilityParent() as? NSWindow === window,
    second.screen.group.accessibilityParent() as? NSWindow === window
  else {
    throw Failure(reason: "window AXChildren missing device buttons")
  }
  let bounds = item.accessibilityFrame()
  guard
    first.screen.accessibilityHitTest(CGPoint(x: bounds.midX, y: bounds.midY)) as? DeviceElement
      === item
  else {
    throw Failure(reason: "AX hit testing")
  }
  print("PASS AXChildren from AppKit window, separate button frames and hit testing")
  first.touchEnabled = false
  guard !item.accessibilityPerformPress() else { throw Failure(reason: "read-only AX press") }
  first.touchEnabled = true
  fleet.setBroadcast(true)
  guard fleet.broadcast else { throw Failure(reason: "broadcast before AXPress") }
  let count = first.completedInputs
  if external {
    print("Waiting for external AX")
  } else if !item.accessibilityPerformPress() {
    throw Failure(reason: "AXPress rejected")
  }
  try await waitFor("AXPress acknowledgement") { first.completedInputs == count + 1 }
  guard second.completedInputs == 0, !item.accessibilityPerformPress() else {
    throw Failure(reason: "AX routed to peer or stale action accepted")
  }
  print("PASS read-only and stale AXPress rejected, targeted activation during group control")
  guard fleet.broadcast, let stream = first.screen.stream else {
    throw Failure(reason: "broadcast")
  }
  let start = Date()
  for phase in ["down", "up"] {
    first.screen.onPointer?(["phase": phase, "stream": stream, "x": 0.5, "y": 0.8])
  }
  try await waitFor("two group receipts") {
    first.completedInputs == count + 2 && second.completedInputs == 1
  }
  print(
    "PASS broadcast on two screens, both acknowledged within",
    Int(-start.timeIntervalSinceNow * 1000), "ms")
}

// Run under one outer pool to model a reader that stays alive between packets.
private func checkPacketMemory() throws {
  let pipe = Pipe()
  let header = Data(#"{"type":"video"}"#.utf8)
  let payload = Data(repeating: 7, count: 2048)
  let packet = Data([0, 0, 0, UInt8(header.count), 0, 0, 8, 0]) + header + payload
  try autoreleasepool {
    let initial = try physicalFootprint()
    for _ in 0..<4096 {
      try pipe.fileHandleForWriting.write(contentsOf: packet)
      guard let (event, data) = try readPacket(from: pipe.fileHandleForReading),
        event.type == "video", data == payload
      else { throw Failure(reason: "packet decoding failed") }
    }
    let current = try physicalFootprint()
    print("Packet memory delta", Int(current) - Int(initial))
    guard current <= initial + 16 * 1024 * 1024 else {
      throw Failure(reason: "packet buffers retained for the lifetime of the reader")
    }
  }
}

// RSS omits compressed pages. Track the process charge while the pipe stays open.
private func physicalFootprint() throws -> UInt64 {
  var usage = task_vm_info_data_t()
  var count = mach_msg_type_number_t(
    MemoryLayout<task_vm_info_data_t>.stride / MemoryLayout<integer_t>.stride)
  let status = withUnsafeMutablePointer(to: &usage) { pointer in
    pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
      task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
    }
  }
  guard status == KERN_SUCCESS else { throw Failure(reason: "task memory unavailable") }
  return usage.phys_footprint
}

@MainActor
private func verifyWall(_ fleet: Fleet, _ serials: [String], layoutOnly: Bool) async throws {
  try await waitFor("discovery") { !fleet.refreshing }
  let start = Date()
  for serial in serials { fleet.add(serial, quality: .low, focus: false) }
  guard fleet.tiles.count == serials.count, let tile = fleet.tiles.first else {
    throw Failure(reason: "device count")
  }
  try await waitFor("all live streams", seconds: 30) { fleet.liveCount == serials.count }
  print("All streams live", serials.count, Int(-start.timeIntervalSinceNow * 1000), "ms")
  guard let window = tile.screen.window else { throw Failure(reason: "no window") }
  if layoutOnly, let screen = window.screen {
    window.setFrame(screen.visibleFrame.insetBy(dx: 5, dy: 5), display: true)
    try await Task.sleep(for: .milliseconds(300))
  }
  var areas: [CGRect] = []
  for item in fleet.tiles {
    try await checkDisplay(item, item.selected, .low, "avc1")
    let area = item.screen.convert(item.screen.picture, to: nil)
    guard !area.isEmpty, !areas.contains(where: { $0.intersects(area) }),
      item.screen.visibleRect.contains(item.screen.picture.insetBy(dx: 1, dy: 1))
    else { throw Failure(reason: "overlapping or clipped previews") }
    areas.append(area)
  }
  if layoutOnly {
    let full = window.frame.width * window.frame.height
    func report(_ name: String, _ rects: [CGRect]) {
      let area = rects.reduce(CGFloat.zero) { $0 + $1.width * $1.height }
      print(
        name, window.frame.size, rects.map { $0.size }, String(format: "%.1f%%", 100 * area / full))
    }
    report("Compact", areas)
    let streams = fleet.tiles.map { $0.screen.stream }
    func deviceGroups() -> [DeviceGroup] {
      window.accessibilityChildren()?.compactMap { $0 as? DeviceGroup } ?? []
    }
    guard
      deviceGroups().map(ObjectIdentifier.init)
        == fleet.tiles.map({ ObjectIdentifier($0.screen.group) })
    else { throw Failure(reason: "missing or reordered window AX groups") }
    fleet.freeLayout = true
    fleet.arrange(.equalHeight)
    try await Task.sleep(for: .milliseconds(300))
    let equal = fleet.tiles.map { $0.screen.group.accessibilityFrame() }
    for (index, rect) in equal.enumerated() {
      guard !rect.isEmpty, window.frame.contains(rect), abs(rect.height - equal[0].height) < 2,
        !equal.prefix(index).contains(where: { $0.intersects(rect) })
      else { throw Failure(reason: "unequal or clipped comparison") }
    }
    report("Equal height", equal)
    fleet.freeLayout = false
    // A hidden device picker must not reserve space or offset the focused picture.
    weak var picker: NSWindow?
    for selected in [tile, fleet.tiles[serials.count - 1]] {
      fleet.select(selected, enlarge: !fleet.detail)
      try await waitFor("centered detail and selected surface") {
        let screen = selected.screen
        let rect = screen.convert(screen.picture, to: nil)
        let content = window.contentLayoutRect
        let groups = deviceGroups()
        return fleet.selected === selected && fleet.detail && selected.visible
          && !fleet.showsSwitcher && picker?.isVisible != true
          && groups.count == 1 && groups.first === screen.group
          && abs(rect.midX - content.midX) < 1
          && (abs(rect.width - content.width) < 2
            || abs(rect.height - (content.height - 47 - WallLayout.footer)) < 2)
          && screen.visibleRect.contains(screen.picture.insetBy(dx: 1, dy: 1))
          && fleet.tiles.allSatisfy { $0 === selected || !$0.visible }
      }
      if selected === tile {
        let before = selected.screen.convert(selected.screen.picture, to: nil)
        let existing = Set(NSApp.windows.filter(\.isVisible).map(ObjectIdentifier.init))
        fleet.showsSwitcher = true
        try await waitFor("visible device picker on the left") {
          picker = NSApp.windows.first {
            $0.isVisible && !existing.contains(ObjectIdentifier($0))
              && $0.frame.midX < window.frame.midX && $0.frame.width >= 288
          }
          return picker != nil
        }
        guard fleet.showsSwitcher,
          selected.screen.convert(selected.screen.picture, to: nil) == before
        else { throw Failure(reason: "picker displaced the focused picture") }
      }
    }
    fleet.showGrid()
    try await waitFor("compact restoration") {
      !fleet.showsSwitcher && deviceGroups().count == serials.count
        && zip(fleet.tiles, areas).allSatisfy { item, rect in
          item.screen.convert(item.screen.picture, to: nil) == rect
        }
    }
    guard fleet.tiles.map({ $0.screen.stream }) == streams, fleet.liveCount == serials.count else {
      throw Failure(reason: "layout changed active subscriptions")
    }
    print("PASS layout comparison without input or stream replacement")
    print("PASS centered detail, floating picker, switch, auto-dismiss and restored AX groups")
    return
  }
  try await waitFor("all AX groups") {
    for tile in fleet.tiles { _ = tile.screen.group.accessibilityChildren() }
    return fleet.tiles.allSatisfy { item in
      item.screen.elements.values.contains { $0.accessibilityLabel() == "ReinKit motion" }
    }
  }
  print("PASS distinct video surfaces and AX subtrees", areas.count)
  for item in fleet.tiles { item.touchEnabled = true }
  func mouse(_ type: NSEvent.EventType, _ y: CGFloat) throws {
    let image = tile.screen.picture
    let point = tile.screen.convert(
      CGPoint(x: image.midX, y: image.maxY - image.height * y), to: nil)
    guard
      let event = NSEvent.mouseEvent(
        with: type, location: point, modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
        context: nil, eventNumber: 1, clickCount: 1, pressure: 1)
    else { throw Failure(reason: "native mouse") }
    window.sendEvent(event)
  }
  fleet.setBroadcast(true)
  let seconds = Int(ProcessInfo.processInfo.environment["REINKIT_WALL_SECONDS"] ?? "") ?? 0
  let clock = ProcessInfo.processInfo
  let startWall = clock.systemUptime
  var count = 0
  var failures = 0
  repeat {
    var latency: [Int] = []
    var receipts = Array(repeating: [Int](), count: serials.count)
    let initial = fleet.tiles.map { item in
      item.screen.stalls = 0
      item.screen.longestGap = 0
      return item.screen.samples
    }
    let began = clock.systemUptime
    for _ in 1...10 {
      count += 1
      try mouse(.leftMouseDown, 0.8)
      for step in 1...12 {
        try await Task.sleep(for: .milliseconds(16))
        try mouse(.leftMouseDragged, 0.8 - CGFloat(step) * 0.015)
      }
      try mouse(.leftMouseUp, 0.62)
      let sent = clock.systemUptime
      for _ in 0..<500 {
        if fleet.tiles.allSatisfy({ $0.completedInputs == count }) { break }
        try await Task.sleep(for: .milliseconds(5))
      }
      guard fleet.broadcast, fleet.tiles.count == serials.count,
        fleet.tiles.allSatisfy({ $0.completedInputs == count && $0.inputError == nil })
      else {
        throw Failure(reason: "missing group receipts")
      }
      latency.append(Int((clock.systemUptime - sent) * 1000))
      for (i, item) in fleet.tiles.enumerated() {
        receipts[i].append(Int((item.lastReceipt - sent) * 1000))
      }
      try await Task.sleep(for: .milliseconds(100))
    }
    let elapsed = clock.systemUptime - began
    let rates = zip(fleet.tiles, initial).map { Double($0.screen.samples - $1) / elapsed }
    print(
      "Group release to last receipt ms", latency, "enqueued fps",
      rates.map { String(format: "%.1f", $0) })
    if seconds > 0 {
      let stats: [String: Any] = [
        "count": count, "seconds": clock.systemUptime - startWall, "fps": rates,
        "receiptMs": receipts, "groupMs": latency,
        "footprintBytes": try physicalFootprint(),
        "maxGapMs": fleet.tiles.map { $0.screen.longestGap },
        "stalls": fleet.tiles.map { $0.screen.stalls },
      ]
      print(
        "Wall sample",
        String(decoding: try JSONSerialization.data(withJSONObject: stats), as: UTF8.self))
    }
    if !rates.allSatisfy({ $0 >= 10 }) || latency.sorted()[5] > 100 || (latency.max() ?? 0) > 250 {
      failures += 1
    }
  } while clock.systemUptime - startWall < Double(seconds)
  print("Wall contacts", count)
  guard failures == 0 else {
    throw Failure(reason: "motion or group input below interactive budget in \(failures) windows")
  }
  fleet.select(tile, enlarge: true)
  try await waitFor("detail isolation") {
    !fleet.broadcast && tile.screen.picture.height > areas[0].height
      && fleet.tiles.dropFirst().allSatisfy { $0.screen.elements.isEmpty }
  }
  fleet.showGrid()
  try await waitFor("restore grid") {
    for tile in fleet.tiles { _ = tile.screen.group.accessibilityChildren() }
    return fleet.tiles.allSatisfy { !$0.screen.elements.isEmpty && $0.phase == .live }
  }
  print("PASS group gestures and return from detail")
}

// Only the loopback runner acknowledges these checkpoints. Check teardown in
// the same process so restarting the app cannot hide retained subscriptions.
@MainActor
private func verifyHostCycles(_ fleet: Fleet, _ serials: [String]) async throws {
  let cycles = 5
  for index in 0..<cycles {
    guard !fleet.broadcast, fleet.tiles.map(\.selected) == serials else {
      throw Failure(reason: "unexpected group activation or target order")
    }
    let target = fleet.tiles[index % serials.count]
    target.touchEnabled = true
    guard let stream = target.screen.stream else { throw Failure(reason: "no test stream") }
    let before = fleet.tiles.map(\.completedInputs)
    for phase in ["down", "up"] {
      target.screen.onPointer?(["phase": phase, "stream": stream, "x": 0.5, "y": 0.8])
    }
    try await waitFor("single target receipt") {
      zip(fleet.tiles, before).allSatisfy { item, count in
        item.completedInputs == count + (item === target ? 1 : 0) && item.inputError == nil
      }
    }
    fleet.stopAll()
    print("Host drained", index + 1)
    let drained = await Task.detached { readLine() == "released" }.value
    guard drained else { throw Failure(reason: "loopback resources retained") }
    print("Host idle footprint", index + 1, try physicalFootprint())
    if index + 1 < cycles {
      for serial in serials { fleet.add(serial, quality: .low, focus: false) }
      try await waitFor("reopened displays") {
        fleet.liveCount == serials.count
          && fleet.tiles.allSatisfy {
            $0.screen.samples >= 8 && $0.screen.display.isReadyForDisplay
          }
      }
    }
  }
  print("PASS independent interactions and release cycles", cycles)
}

@MainActor
private func verifyWeb(_ fleet: Fleet, _ serial: String, _ second: String, _ point: CGPoint)
  async throws
{
  try await waitFor("Web discovery") {
    [serial, second].allSatisfy { id in fleet.online.contains { $0.id == id && $0.platform == .web }
    }
  }
  fleet.add(serial)
  fleet.add(second, focus: false)
  guard let tile = fleet.selected, let peer = fleet.tiles.last, tile !== peer else {
    throw Failure(reason: "Web wall selection")
  }
  try await checkDisplay(tile, serial, .medium, "avc1")
  try await checkDisplay(peer, second, .medium, "avc1")
  try await verifyFreeLayout(fleet, tile, peer)
  fleet.setBroadcast(true)
  guard !fleet.broadcast, !tile.screen.interactive, tile.access == "available",
    peer.access == "watch"
  else {
    throw Failure(reason: "read-only wall")
  }
  func click() throws {
    let screen = tile.screen
    guard let window = screen.window else { throw Failure(reason: "no Web window") }
    let image = screen.picture
    let location = screen.convert(
      CGPoint(x: image.minX + point.x * image.width, y: image.maxY - point.y * image.height),
      to: nil)
    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
      guard
        let event = NSEvent.mouseEvent(
          with: type, location: location, modifierFlags: [],
          timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
          context: nil, eventNumber: 1, clickCount: 1, pressure: 1)
      else { throw Failure(reason: "Web click") }
      window.sendEvent(event)
    }
  }
  try click()
  fleet.select(tile, enlarge: true)
  tile.selectTab("tab2")
  try await waitFor("second Web tab") { tile.activeTab == "tab2" && tile.phase == .live }
  tile.selectTab("main")
  try await waitFor("first Web tab") { tile.activeTab == "main" && tile.phase == .live }
  tile.takeover(true)
  try await waitFor("takeover") { tile.screen.interactive && tile.access == "held" }
  try click()
  try await waitFor("manual click") { tile.completedInputs == 1 }
  fleet.toggleWebSize()
  try await waitFor("interactive 100%") {
    tile.screen.panViewport && tile.screen.picture.size == tile.screen.videoSize
  }
  try await panWebViewport(tile, option: true)
  try click()
  try await waitFor("click after panning at 100%", seconds: 3) { tile.completedInputs == 2 }
  guard let window = tile.screen.window, window.firstResponder === tile.screen,
    tile.screen.keyboardAllowed
  else { throw Failure(reason: "keyboard focus after Web click") }
  if !window.isKeyWindow {
    window.makeKeyAndOrderFront(nil)
    NSApp.activate()
    try await waitFor("active Web keyboard window") { window.isKeyWindow }
  }
  guard fleet.selected === tile else { throw Failure(reason: "Web keyboard selection lost") }
  func key(_ code: UInt16, _ characters: String) throws {
    guard
      let event = NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
        context: nil, characters: characters, charactersIgnoringModifiers: characters,
        isARepeat: false, keyCode: code)
    else { throw Failure(reason: "Web key event") }
    window.sendEvent(event)
  }
  try key(0, "a")
  try key(11, "b")
  try key(51, "\u{7f}")
  let none = NSRange(location: NSNotFound, length: 0)
  tile.screen.setMarkedText(
    "zhong", selectedRange: NSRange(location: 5, length: 0), replacementRange: none)
  tile.screen.insertText("中👩‍💻", replacementRange: none)
  try await waitFor("Web keyboard entry") { tile.completedInputs == 6 || tile.inputError != nil }
  guard tile.inputError == nil else { throw Failure(reason: "keyboard rejected") }
  print("PASS focused Web keyboard")
  fleet.toggleWebSize()
  tile.takeover(false)
  try await waitFor("release") {
    !tile.screen.interactive && tile.access == "available" && tile.phase == .live
  }
  guard peer.phase == .live, !peer.screen.interactive else {
    throw Failure(reason: "Web viewer isolation")
  }
  fleet.showGrid()
  var request = WebConfiguration()
  request.origins = "invalid"
  guard request.command?["mode"] as? String == "public",
    request.command?["origins"] as? [String] == []
  else { throw Failure(reason: "public Web defaults") }
  request.restricted = true
  guard request.command == nil else { throw Failure(reason: "invalid restricted origin") }
  request.origins = "https://example.org"
  guard request.command?["mode"] as? String == "restricted",
    request.command?["origins"] as? [String] == ["https://example.org"]
  else { throw Failure(reason: "restricted Web origins") }
  request.restricted = false
  request.width = "8193"
  guard request.command == nil else { throw Failure(reason: "invalid Web width") }
  request.width = "1536"
  request.height = "960"
  request.takeover = true
  request.text = true
  fleet.createWeb(request)
  try await waitFor("Web creation") { !fleet.creatingWeb }
  guard let created = fleet.selected, fleet.ownedWeb == [created.selected],
    fleet.tiles.count == 3, fleet.webError == nil
  else { throw Failure(reason: fleet.webError ?? "new Web target not selected") }
  try await checkDisplay(created, created.selected, .medium, "avc1")
  try await waitFor("selected Web control") {
    created.access == "held" && created.screen.interactive
  }
  guard created.resolution == "1536 × 960", created.webText, !fleet.canBroadcast
  else { throw Failure(reason: "Web creation options") }
  guard let base = ProcessInfo.processInfo.environment["REINKIT_WEB_DEMO_URL"],
    created.address == base + "/"
  else {
    throw Failure(reason: "current Web address")
  }
  created.webNavigate("navigate", url: base + "/second?omit-query#fragment")
  try await waitFor("Web address") {
    created.address == base + "/second" && created.screen.interactive
  }
  created.webNavigate("back")
  try await waitFor("Web back") { created.address == base + "/" && created.screen.interactive }
  print("PASS Web navigation")
  fleet.clearSelection()
  try await waitFor("clear Web selection and release control") {
    fleet.selected == nil && !fleet.detail && !fleet.broadcast && !fleet.showsTree
      && created.access == "available" && !created.screen.interactive
  }
  fleet.select(created)
  try await waitFor("select again") { created.access == "held" }
  fleet.closeWeb(created.selected)
  try await waitFor("close owned Web target") {
    fleet.selected == nil && fleet.ownedWeb.isEmpty && fleet.tiles.count == 2
      && !fleet.online.contains(where: { $0.id == created.selected })
  }
  guard tile.phase == .live, peer.phase == .live else {
    throw Failure(reason: "shared browsers disconnected")
  }
  print("PASS Web selection cleared without fallback or automatic takeover")
  print("PASS Web creation, viewport, permissions and scoped close")
  fleet.select(tile)
  tile.takeover(true)
  try await waitFor("takeover before exit") { tile.screen.interactive }
  print("PASS Web wall, independent tabs, takeover, window click and release")
}

@MainActor
private func verifyFreeLayout(_ fleet: Fleet, _ tile: Monitor, _ peer: Monitor) async throws {
  guard let window = tile.screen.window else { throw Failure(reason: "layout window missing") }
  let streams = fleet.tiles.map { $0.screen.stream }
  func area(_ item: Monitor) -> CGRect {
    item.screen.convert(item.screen.picture, to: nil)
  }
  func near(_ a: CGFloat, _ b: CGFloat) -> Bool { abs(a - b) <= 1 }
  let initial = area(tile)
  let neighbor = area(peer)
  func verifyWebSize(_ item: Monitor) throws {
    let rect = area(item)
    let viewport = item.screen.videoSize
    guard rect.width <= viewport.width + 1, rect.height <= viewport.height + 1 else {
      throw Failure(reason: "preview exceeds CSS viewport")
    }
    print(
      "Web viewport", viewport, "shown in points", rect.size, "display scale",
      window.backingScaleFactor)
  }
  try verifyWebSize(tile)
  try verifyWebSize(peer)
  let before = window.frame
  if let screen = window.screen {
    window.setFrame(screen.visibleFrame, display: true)
    try await Task.sleep(for: .milliseconds(250))
    try verifyWebSize(tile)
    try verifyWebSize(peer)
    let width = window.contentLayoutRect.width - 20 - WallLayout.gap
    let height = window.contentLayoutRect.height - 100 - WallLayout.bars
    let largest = min(
      width / 2, height * 16 / 9, peer.screen.videoSize.width, tile.screen.videoSize.width)
    guard area(tile).width + 1 >= largest, area(peer).width + 1 >= largest else {
      throw Failure(reason: "maximized window unnecessarily shrank Web previews")
    }
    window.setFrame(before, display: true)
    try await waitFor("compact window restored") { area(tile) == initial && area(peer) == neighbor }
  }
  func clickGap() async throws {
    fleet.select(peer)
    let middle = CGPoint(
      x: (min(initial.maxX, neighbor.maxX) + max(initial.minX, neighbor.minX)) / 2,
      y: (min(initial.maxY, neighbor.maxY) + max(initial.minY, neighbor.minY)) / 2)
    guard fleet.selected != nil, !initial.contains(middle), !neighbor.contains(middle) else {
      throw Failure(reason: "missing wall gap between \(initial) and \(neighbor)")
    }
    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
      guard
        let event = NSEvent.mouseEvent(
          with: type, location: middle, modifierFlags: [],
          timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
          context: nil, eventNumber: 1, clickCount: 1, pressure: 1)
      else { throw Failure(reason: "wall background event") }
      window.sendEvent(event)
    }
    try await waitFor("deselect on blank wall") { fleet.selected == nil }
  }
  try await clickGap()
  fleet.freeLayout = true
  try await Task.sleep(for: .milliseconds(200))
  try await clickGap()
  print("PASS background click clears focus in compact and free layouts")
  guard area(tile) == initial, area(peer) == neighbor else {
    throw Failure(reason: "free layout jumped")
  }
  func drag(_ from: CGPoint, _ delta: CGPoint) async throws {
    for (type, scale) in [
      (NSEvent.EventType.leftMouseDown, 0.0), (.leftMouseDragged, 0.4),
      (.leftMouseDragged, 1.0), (.leftMouseUp, 1.0),
    ] {
      let location = CGPoint(x: from.x + delta.x * scale, y: from.y + delta.y * scale)
      guard
        let event = NSEvent.mouseEvent(
          with: type, location: location, modifierFlags: [],
          timestamp: ProcessInfo.processInfo.systemUptime,
          windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1,
          pressure: 1)
      else { throw Failure(reason: "wall gesture event") }
      window.sendEvent(event)
      try await Task.sleep(for: .milliseconds(50))
    }
  }
  try await drag(
    CGPoint(x: initial.minX + 50, y: initial.maxY + WallLayout.footer + 11), CGPoint(x: 25, y: -20))
  try await waitFor("drag title only", seconds: 3) {
    near(area(tile).minX, initial.minX + 25) && near(area(tile).maxY, initial.maxY - 20)
  }
  guard fleet.selected === tile else { throw Failure(reason: "title did not select card") }
  let moved = area(tile)
  try await drag(CGPoint(x: moved.maxX - 10, y: moved.minY + 12), CGPoint(x: 64, y: -36))
  try await waitFor("resize corner only", seconds: 3) {
    near(area(tile).width, moved.width + 64) && near(area(tile).height, moved.height + 36)
  }
  let enlarged = area(tile)
  guard area(peer) == neighbor, near(enlarged.minX, moved.minX), near(enlarged.maxY, moved.maxY),
    tile.completedInputs == 0, peer.completedInputs == 0
  else { throw Failure(reason: "drag displaced peer or submitted input") }
  window.setFrame(before.insetBy(dx: -48, dy: -32), display: true)
  try await Task.sleep(for: .milliseconds(200))
  guard area(tile).size == enlarged.size, area(peer).size == neighbor.size else {
    throw Failure(reason: "window resize scaled free cards")
  }
  window.setFrame(before, display: true)
  try await Task.sleep(for: .milliseconds(250))
  try await waitFor("window restored", seconds: 3) { area(tile) == enlarged }
  for count in 1...2 {
    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
      guard
        let event = NSEvent.mouseEvent(
          with: type,
          location: CGPoint(x: enlarged.minX + 45, y: enlarged.maxY + WallLayout.footer + 10),
          modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
          windowNumber: window.windowNumber, context: nil, eventNumber: count, clickCount: count,
          pressure: 1)
      else { throw Failure(reason: "double click on card title") }
      window.sendEvent(event)
      try await Task.sleep(for: .milliseconds(20))
    }
  }
  try await waitFor("detail enlarged", seconds: 3) { area(tile).width > enlarged.width + 20 }
  let fit = area(tile)
  fleet.toggleWebSize()
  try await waitFor("100% CSS viewport", seconds: 3) {
    tile.screen.panViewport && area(tile).size == tile.screen.videoSize
      && tile.screen.visibleRect.width < tile.screen.videoSize.width
  }
  try await panWebViewport(tile, option: false)
  fleet.toggleWebSize()
  try await waitFor("fit after 100%") { area(tile) == fit && !tile.screen.panViewport }
  guard tile.completedInputs == 0 else { throw Failure(reason: "viewport pan sent input") }
  fleet.toggleWebSize()
  fleet.showGrid()
  guard !fleet.actualWebSize else { throw Failure(reason: "viewport zoom leaked into wall") }
  print("PASS Web 100% viewport, local pan and fit")
  try await waitFor("free layout after detail") { area(tile) == enlarged && area(peer) == neighbor }
  fleet.freeLayout = false
  try await waitFor("compact reflow") { area(tile) == initial && area(peer) == neighbor }
  fleet.freeLayout = true
  try await waitFor("saved free layout") { area(tile) == enlarged && area(peer) == neighbor }
  fleet.arrange(.compact)
  try await waitFor("tidy free layout") { area(tile) == initial && area(peer) == neighbor }
  fleet.freeLayout = false
  guard streams == fleet.tiles.map({ $0.screen.stream }) else {
    throw Failure(reason: "layout changed streams")
  }
  print("PASS free layout drag, proportional resize, window resize, detail and stream continuity")
}

@MainActor
private func panWebViewport(_ tile: Monitor, option: Bool) async throws {
  // macOS locks the dominant axis of a scroll gesture. Exercise each axis separately.
  for horizontal in [false, true] {
    let visible = tile.screen.visibleRect
    guard
      let cg = CGEvent(
        scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: horizontal ? 0 : -80,
        wheel2: horizontal ? -48 : 0, wheel3: 0)
    else { throw Failure(reason: "viewport wheel event") }
    cg.flags = option ? .maskAlternate : []
    guard let scroll = NSEvent(cgEvent: cg) else { throw Failure(reason: "viewport scroll event") }
    tile.screen.scrollWheel(with: scroll)
    try await waitFor(horizontal ? "horizontal viewport pan" : "vertical viewport pan", seconds: 3)
    {
      let current = tile.screen.visibleRect
      return horizontal
        ? abs(current.minX - visible.minX) > 1 : abs(current.minY - visible.minY) > 1
    }
  }
}
