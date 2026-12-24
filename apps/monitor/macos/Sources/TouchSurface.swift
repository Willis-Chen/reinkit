import AVFoundation
import AppKit

/// Coordinates crossing the local pipe are normalized to the image, with a top-left origin.
@MainActor
class TouchSurface: KeyboardSurface {
  var tree: [RemoteNode] = []
  var elements: [String: DeviceElement] = [:]
  var observation: String?
  var onPress: ((String, String, String) -> Bool)?
  let group = DeviceGroup()
  override func accessibilityHitTest(_ point: NSPoint) -> Any? {
    group.accessibilityHitTest(point)
  }

  var onSelect: (() -> Void)?
  var onPointer: (([String: Any]) -> Void)?
  var videoSize = CGSize.zero
  var panViewport = false
  var stream: String?
  var interactive = false {
    didSet {
      if !interactive {
        cancelContact()
        keyboardAllowed = false
      }
    }
  }
  private var pressed = false
  private var wheel = CGPoint.zero
  private var localPan = false

  var picture: CGRect {
    guard videoSize.width > 0, videoSize.height > 0 else { return .zero }
    return AVMakeRect(aspectRatio: videoSize, insideRect: bounds)
  }

  // Manual highlights and AX frames must agree, including letterboxing and the AppKit Y axis.
  func pictureRect(_ area: CGRect) -> CGRect {
    let image = picture
    let y = isFlipped ? area.minY : 1 - area.maxY
    return CGRect(
      x: image.minX + area.minX * image.width,
      y: image.minY + y * image.height, width: area.width * image.width,
      height: area.height * image.height)
  }

  private func normalized(_ event: NSEvent, clamp: Bool = false) -> CGPoint? {
    let rect = picture
    let point = convert(event.locationInWindow, from: nil)
    guard !rect.isEmpty, clamp || rect.contains(point) else { return nil }
    let x = (point.x - rect.minX) / rect.width
    let y = (point.y - rect.minY) / rect.height
    return CGPoint(x: min(1, max(0, x)), y: min(1, max(0, isFlipped ? y : 1 - y)))
  }

  private func send(_ phase: String, _ point: CGPoint = .zero, dx: Int = 0, dy: Int = 0) {
    guard let stream else { return }
    onPointer?(["phase": phase, "stream": stream, "x": point.x, "y": point.y, "dx": dx, "dy": dy])
  }

  func cancelContact() {
    releaseKeyboard()
    if pressed { send("cancel") }
    pressed = false
    wheel = .zero
  }

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { interactive }

  override func mouseDown(with event: NSEvent) {
    cancelContact()
    guard let point = normalized(event) else { return }
    guard interactive else {
      onSelect?()
      return
    }
    pressed = true
    send("down", point)
    focusKeyboard(at: convert(event.locationInWindow, from: nil))
  }

  override func mouseDragged(with event: NSEvent) {
    guard pressed, let point = normalized(event, clamp: true) else { return }
    send("move", point)
  }

  override func mouseUp(with event: NSEvent) {
    guard pressed, let point = normalized(event, clamp: true) else {
      cancelContact()
      return
    }
    pressed = false
    send("up", point)
  }

  override func scrollWheel(with event: NSEvent) {
    // Keep inertial scrolling local even after the user releases Option.
    if panViewport && !pressed {
      if event.phase == .began || (event.phase.isEmpty && event.momentumPhase.isEmpty) {
        localPan = false
      }
      if !interactive || event.modifierFlags.contains(.option) { localPan = true }
      if localPan {
        super.scrollWheel(with: event)
        return
      }
    }
    guard interactive, !pressed, let point = normalized(event) else { return }
    if event.phase == .began { wheel = .zero }
    // Trackpads supply point deltas. Preserve fractional movement across events.
    let unit: CGFloat = event.hasPreciseScrollingDeltas ? 36 : 1
    wheel.x += event.scrollingDeltaX / unit
    wheel.y += event.scrollingDeltaY / unit
    let dx = Int(wheel.x)
    let dy = Int(wheel.y)
    guard dx != 0 || dy != 0 else { return }
    wheel.x -= CGFloat(dx)
    wheel.y -= CGFloat(dy)
    send("wheel", point, dx: dx, dy: dy)
  }
}
