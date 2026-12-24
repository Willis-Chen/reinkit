import CoreGraphics
import Foundation

/// Frames include both device bars. Only the video contributes to usable area.
struct WallLayout {
  static let header: CGFloat = 23
  static let footer: CGFloat = 24
  static let bars = header + footer
  static let gap: CGFloat = 8
  static let minimumWidth: CGFloat = 92
  static let minimumHeight: CGFloat = 120

  let frames: [CGRect]
  let height: CGFloat

  static func focusFrame(ratio: CGFloat, in size: CGSize) -> CGRect {
    guard ratio.isFinite, ratio > 0, size.width > 0, size.height > footer else { return .zero }
    let video = min(size.height - footer, size.width / ratio)
    let width = video * ratio
    let height = video + footer
    return CGRect(
      x: (size.width - width) / 2, y: (size.height - height) / 2, width: width, height: height)
  }

  init(
    _ ratios: [CGFloat], in size: CGSize, equalHeight: Bool, limits: [CGFloat]? = nil,
    native: [CGFloat]? = nil
  ) {
    let caps = limits ?? Array(repeating: CGFloat.infinity, count: ratios.count)
    precondition(caps.count == ratios.count && (native == nil || native?.count == ratios.count))
    guard size.width > 0, size.height > 0, !ratios.isEmpty else {
      frames = Array(repeating: .zero, count: ratios.count)
      height = 0
      return
    }
    let limit = min(
      ratios.count, max(1, Int((size.width + Self.gap) / (Self.minimumWidth + Self.gap))))
    var best: [CGRect] = []
    var score: CGFloat = 0
    var bestAtPixelSize = false
    func consider(_ rects: [CGRect]) {
      guard !rects.isEmpty else { return }
      var area: CGFloat = 0
      var shortest = CGFloat.infinity
      var tallest: CGFloat = 0
      var atPixelSize = native != nil
      for (i, rect) in rects.enumerated() {
        let h = rect.height - Self.bars
        if let native, h + 0.01 < native[i] { atPixelSize = false }
        guard h >= Self.minimumHeight, rect.width >= Self.minimumWidth else { return }
        shortest = min(shortest, h)
        tallest = max(tallest, h)
        area += rect.width * h
      }
      // Favor balanced heights when downscaling. Once every picture reaches
      // pixel size, use the remaining space without penalizing large sources.
      let balance: CGFloat = native == nil ? 0.24 : min(0.5, Self.minimumHeight / shortest)
      let value = atPixelSize ? area : area * (1 - balance + balance * shortest / tallest)
      if (atPixelSize && !bestAtPixelSize) || (atPixelSize == bestAtPixelSize && value > score) {
        bestAtPixelSize = atPixelSize
        score = value
        best = rects
      }
    }
    // Prefer fewer rows when multiple arrangements reach the same pixel limits.
    for columns in (1...limit).reversed() {
      let rows = (ratios.count + columns - 1) / columns
      guard CGFloat(rows) * (Self.minimumHeight + Self.bars + Self.gap) <= size.height + Self.gap
      else { continue }
      if !equalHeight && rows > 1 && (native != nil || !ratios.count.isMultiple(of: columns)) {
        consider(Self.stacks(ratios, columns, size, caps: caps, native: native))
      }
      consider(Self.grid(ratios, columns, size, caps: caps))
    }
    // Large fleets scroll at a legible size. Keep every display mounted.
    if best.isEmpty {
      let target = max(Self.minimumHeight, 130 / (ratios.min() ?? 1))
      let columns = max(1, Int((size.width + Self.gap) / (target * (ratios.max() ?? 1) + Self.gap)))
      best = Self.grid(ratios, min(columns, ratios.count), size, caps: caps, scrolling: true)
    }
    frames = best
    height = max(size.height, best.map(\.maxY).max() ?? 0)
  }

  // Share a row or column between its pictures. Once a picture reaches its
  // limit, redistribute the space it no longer needs among the others.
  private static func fit(_ parts: [(factor: CGFloat, limit: CGFloat)], in space: CGFloat)
    -> CGFloat
  {
    var remaining = space
    var weight = parts.reduce(CGFloat.zero) { $0 + $1.factor }
    var length = remaining / weight
    guard parts.contains(where: { $0.limit < length }) else { return length }
    for part in parts.sorted(by: { $0.limit < $1.limit }) {
      if length <= part.limit { return length }
      remaining -= part.limit * part.factor
      weight -= part.factor
      if weight < 0.000001 { return part.limit }
      length = remaining / weight
    }
    return length
  }

  private static func grid(
    _ ratios: [CGFloat], _ columns: Int, _ size: CGSize, caps: [CGFloat], scrolling: Bool = false
  ) -> [CGRect] {
    let rows = stride(from: 0, to: ratios.count, by: columns).map {
      ratios[$0..<min($0 + columns, ratios.count)]
    }
    let videoSpace = size.height + gap - CGFloat(rows.count) * (bars + gap)
    var h =
      scrolling ? CGFloat.infinity : fit(rows.map { (1, caps[$0.indices].max()!) }, in: videoSpace)
    for row in rows {
      let available = size.width - CGFloat(row.count - 1) * gap
      let parts = row.indices.map { (ratios[$0], caps[$0]) }
      // A row whose pictures all fit places no constraint on the other rows.
      if parts.reduce(CGFloat.zero, { $0 + $1.0 * $1.1 }) > available {
        h = min(h, fit(parts, in: available))
      }
    }
    if !h.isFinite { h = caps.max()! }
    h = max(1, h)
    // Cap each image independently, then pack the remaining space around the actual cards.
    let heights = caps.map { min(h, $0) }
    let rowHeights = rows.map { heights[$0.indices].max()! + bars }
    let occupied = rowHeights.reduce(0, +) + gap * CGFloat(rows.count - 1)
    var y = max(0, (size.height - occupied) / 2)
    var result: [CGRect] = []
    for (row, rowHeight) in zip(rows, rowHeights) {
      let widths = row.indices.map { ratios[$0] * heights[$0] }
      var x = (size.width - widths.reduce(0, +) - CGFloat(row.count - 1) * gap) / 2
      for (index, width) in zip(row.indices, widths) {
        let height = heights[index] + bars
        result.append(CGRect(x: x, y: y + (rowHeight - height) / 2, width: width, height: height))
        x += width + gap
      }
      y += rowHeight + gap
    }
    return result
  }

  /// Put the shorter stacks first so moving a device to the front gives it more space.
  private static func stacks(
    _ ratios: [CGFloat], _ columns: Int, _ size: CGSize, caps: [CGFloat], native: [CGFloat]?
  )
    -> [CGRect]
  {
    let extra = ratios.count % columns
    var start = 0
    let groups = (0..<columns).map { i -> ArraySlice<CGFloat> in
      let end = start + ratios.count / columns + (i >= columns - extra ? 1 : 0)
      defer { start = end }
      return ratios[start..<end]
    }
    var widths = groups.map { column in
      let available = size.height + gap - CGFloat(column.count) * (bars + gap)
      return fit(column.indices.map { (1 / ratios[$0], ratios[$0] * caps[$0]) }, in: available)
    }
    let available = size.width - CGFloat(columns - 1) * gap
    // Shrink tall singletons before squeezing every screen in a shorter stack.
    let totalWidth = widths.reduce(0, +)
    if totalWidth > available {
      let factors = groups.map { $0.max()! }
      let h = fit(zip(factors, widths).map { ($0, $1 / $0) }, in: available)
      widths = zip(factors, widths).map { min($0 * h, $1) }
    }
    var heights = Array(repeating: CGFloat.zero, count: ratios.count)
    var spareWidth = max(0, available - totalWidth)
    for (index, column) in groups.enumerated() {
      let width = widths[index]
      for i in column.indices { heights[i] = min(width / ratios[i], caps[i]) }
      // Equal widths can leave a high-resolution page below pixel size while
      // its neighbor is enlarged. Rebalance within this stack when both fit.
      guard let native, spareWidth > 0, column.count > 1 else { continue }
      let target = column.indices.map { min(native[$0], (width + spareWidth) / ratios[$0]) }
      let extra = heights[column.indices].reduce(0, +) - target.reduce(0, +)
      guard extra >= 0 else { continue }
      let surplus = zip(heights[column.indices], target).map { max(0, $0 - $1) }
      let total = surplus.reduce(0, +)
      guard total > extra + 0.001 else { continue }
      for (i, j) in column.indices.enumerated() {
        heights[j] = target[i] + extra * surplus[i] / total
      }
      widths[index] = column.indices.map { heights[$0] * ratios[$0] }.max()!
      spareWidth -= widths[index] - width
    }
    var x = max(0, (available - widths.reduce(0, +)) / 2)
    var result: [CGRect] = []
    for (column, width) in zip(groups, widths) {
      let videoSpace = size.height + gap - CGFloat(column.count) * (bars + gap)
      let heights = heights[column.indices]
      var y = max(0, (videoSpace - heights.reduce(0, +)) / 2)
      for (ratio, video) in zip(column, heights) {
        let height = video + bars
        let actual = video * ratio
        result.append(CGRect(x: x + (width - actual) / 2, y: y, width: actual, height: height))
        y += height + gap
      }
      x += width + gap
    }
    return result
  }
}

/// Source pixels and AppKit points are different units on Retina displays.
struct WallItem: Equatable {
  let id: String
  let pixels: CGSize
  var isWeb = false
  var ready: Bool { pixels.width > 0 && pixels.height > 0 }
  var sourceRatio: CGFloat { ready ? pixels.width / pixels.height : 9 / 16 }
  // Keep the controls usable for extremely narrow or wide Web pages. The
  // player letterboxes the original image without changing its input space.
  var ratio: CGFloat { min(4, max(0.25, sourceRatio)) }
  // A browser reports its viewport in CSS pixels, already a logical unit.
  // Keep low-resolution mobile streams usable on Retina without stretching
  // them past one point per source pixel. Leave larger streams at pixel size.
  func previewLimit(scale: CGFloat) -> CGSize {
    guard ready else { return .zero }
    let factor = isWeb ? 1 : min(1, max(1 / scale, 360 / min(pixels.width, pixels.height)))
    return CGSize(width: pixels.width * factor, height: pixels.height * factor)
  }
  // A large display is extra workspace. A connecting or failed stream has no
  // native dimensions yet, so it needs its own smaller, finite placeholder.
  func previewHeight(scale: CGFloat) -> CGFloat {
    guard ready else { return 320 }
    let limit = previewLimit(scale: scale)
    return max(min(limit.height, limit.width / ratio), minimumHeight)
  }

  private var minimumHeight: CGFloat {
    max(WallLayout.minimumHeight, WallLayout.minimumWidth / ratio)
  }

  func pixelHeight(scale: CGFloat) -> CGFloat {
    guard ready else { return 320 }
    return max(min(pixels.height, pixels.width / ratio) / scale, minimumHeight)
  }
}

struct WallSpace: Equatable {
  var items: [WallItem] = []
  var size: CGSize = .zero
  var scale: CGFloat = 1

  enum Arrangement { case compact, equalHeight, equalWidth }

  func arrange(_ style: Arrangement = .compact) -> [String: CGRect] {
    let ratios = items.map(\.ratio)
    // Very small sources still need room for the controls. The video itself is
    // capped independently inside that space, including for a 2 px Web viewport.
    let limits = items.map { $0.previewHeight(scale: scale) }
    let layout: WallLayout
    if style == .equalWidth {
      let ratio = ratios.min() ?? 1
      let width = zip(ratios, limits).map { $0 * $1 }.min() ?? 0
      layout = WallLayout(
        Array(repeating: ratio, count: ratios.count), in: size, equalHeight: true,
        limits: Array(repeating: width / ratio, count: ratios.count))
    } else if style == .equalHeight {
      layout = WallLayout(
        ratios, in: size, equalHeight: true,
        limits: Array(repeating: limits.min() ?? 0, count: items.count))
    } else {
      layout = WallLayout(
        ratios, in: size, equalHeight: false, limits: limits,
        native: items.map { $0.pixelHeight(scale: scale) })
    }
    var result: [String: CGRect] = [:]
    for (item, box) in zip(items, layout.frames) {
      var rect = box
      if style == .equalWidth {
        rect.size.height = box.width / item.ratio + WallLayout.bars
        rect.origin.y = box.midY - rect.height / 2
      }
      result[item.id] = rect
    }
    return result
  }
}

/// Keep wall coordinates in points across window resizing, detail view and layout changes.
/// The target ID survives reordering and a stream reconnect.
struct FreeLayout {
  private(set) var frames: [String: CGRect] = [:]
  private var pending = Set<String>()

  mutating func arrange(in space: WallSpace, _ style: WallSpace.Arrangement) {
    frames = space.arrange(style)
    pending = Set(space.items.filter { !$0.ready }.map(\.id))
  }

  mutating func sync(_ space: WallSpace) {
    let ids = Set(space.items.map(\.id))
    frames = frames.filter { ids.contains($0.key) }
    pending.formIntersection(ids)
    guard !space.items.isEmpty, space.size.width > 0, space.size.height > 0 else { return }
    if frames.isEmpty {
      arrange(in: space, .compact)
      return
    }
    var defaults: [String: CGRect]?
    for item in space.items {
      if item.ready, pending.remove(item.id) != nil { frames[item.id] = nil }
      if let old = frames[item.id] {
        guard item.ready else { continue }
        let video = old.height - WallLayout.bars
        if abs(old.width - video * item.ratio) > 0.01 {
          let length = max(old.width, video)
          let height = length / max(1, item.ratio)
          frames[item.id] = CGRect(
            origin: old.origin,
            size: CGSize(width: height * item.ratio, height: height + WallLayout.bars))
        }
      } else {
        if !item.ready { pending.insert(item.id) }
        if defaults == nil { defaults = space.arrange() }
        guard var rect = defaults?[item.id] else { continue }
        // New devices take a vacant slot without displacing hand-positioned neighbors.
        if frames.values.contains(where: { $0.intersects(rect) }) {
          rect.origin = vacancy(for: rect.size, in: space.size)
        }
        frames[item.id] = rect
      }
    }
  }

  private func vacancy(for size: CGSize, in bounds: CGSize) -> CGPoint {
    let xs = [CGFloat.zero] + frames.values.map { $0.maxX + WallLayout.gap }.sorted()
    let ys = [CGFloat.zero] + frames.values.map { $0.maxY + WallLayout.gap }.sorted()
    for y in ys {
      for x in xs where x + size.width <= bounds.width {
        let rect = CGRect(x: x, y: y, width: size.width, height: size.height)
        if !frames.values.contains(where: { $0.intersects(rect) }) { return rect.origin }
      }
    }
    return CGPoint(x: 0, y: ys.last ?? 0)
  }

  mutating func drag(_ id: String, from start: CGRect, by delta: CGSize, resize: Bool) {
    guard frames[id] != nil, start.width > 0, start.height > WallLayout.bars else { return }
    pending.remove(id)
    var rect = start
    if resize {
      let h = start.height - WallLayout.bars
      let ratio = start.width / h
      // Project the dragged corner onto the aspect-ratio diagonal.
      let change = (delta.width * ratio + delta.height) / (ratio * ratio + 1)
      let height = max(WallLayout.minimumHeight, WallLayout.minimumWidth / ratio, h + change)
      rect.size = CGSize(width: height * ratio, height: height + WallLayout.bars)
    } else {
      rect.origin = CGPoint(
        x: max(0, start.minX + delta.width), y: max(0, start.minY + delta.height))
    }
    frames[id] = rect
  }
}
