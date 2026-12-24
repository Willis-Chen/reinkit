import SwiftUI

/// Track in window coordinates so moving the card never shifts the drag origin.
/// Only the title and the footer grip own this view. Device input stays on TouchSurface.
struct WallHandle: NSViewRepresentable {
  let fleet: Fleet
  let tile: Monitor
  let resize: Bool

  func makeNSView(context: Context) -> Handle {
    Handle()
  }

  func updateNSView(_ view: Handle, context: Context) {
    view.fleet = fleet
    view.tile = tile
    view.resize = resize
  }

  final class Handle: NSView {
    weak var fleet: Fleet?
    weak var tile: Monitor?
    var resize = false
    private var origin: CGPoint?
    private var initial: CGRect?
    private var dragged = false

    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func resetCursorRects() {
      addCursorRect(bounds, cursor: resize ? .crosshair : .openHand)
    }

    override func mouseDown(with event: NSEvent) {
      guard let fleet, let tile, !fleet.detail else { return }
      fleet.cancelContacts()
      origin = event.locationInWindow
      initial = fleet.freeLayout ? fleet.placement.frames[tile.selected] : nil
      dragged = false
      fleet.select(tile)
    }

    override func mouseDragged(with event: NSEvent) {
      guard let fleet, let tile, let origin, !fleet.detail else { return }
      let point = event.locationInWindow
      let delta = CGSize(width: point.x - origin.x, height: origin.y - point.y)
      guard dragged || hypot(delta.width, delta.height) >= 3 else { return }
      dragged = true
      if let initial { fleet.drag(tile, from: initial, by: delta, resize: resize) }
    }

    override func mouseUp(with event: NSEvent) {
      defer {
        origin = nil
        initial = nil
      }
      guard let fleet, let tile, origin != nil, !fleet.detail else { return }
      if !dragged {
        if event.clickCount == 2 && !resize { fleet.select(tile, enlarge: true) }
      } else if initial != nil {
        mouseDragged(with: event)
      } else if !resize, !fleet.freeLayout {
        let point = event.locationInWindow
        if let peer = fleet.tiles.first(where: { peer in
          let screen = peer.screen
          guard screen.window === window else { return false }
          let rect = screen.convert(screen.bounds, to: nil)
          let shift = peer.isWeb ? WallLayout.footer : 0
          return rect.insetBy(dx: 0, dy: -WallLayout.header).offsetBy(dx: 0, dy: shift).contains(
            point)
        }) {
          fleet.swap(tile, with: peer)
        }
      }
    }
  }
}

/// Receive clicks in the scrollable canvas without competing with controls or gestures on a tile.
struct WallBackground: NSViewRepresentable {
  let fleet: Fleet
  let occupied: [CGRect]

  func makeNSView(context: Context) -> Canvas { Canvas() }
  func updateNSView(_ view: Canvas, context: Context) {
    view.fleet = fleet
    view.occupied = occupied
  }

  final class Canvas: NSView {
    weak var fleet: Fleet?
    var occupied: [CGRect] = []
    override var isFlipped: Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
      let local = convert(point, from: superview)
      guard !occupied.contains(where: { $0.contains(local) }) else { return nil }
      return super.hitTest(point)
    }

    override func mouseDown(with event: NSEvent) { fleet?.clearSelection() }
  }
}
