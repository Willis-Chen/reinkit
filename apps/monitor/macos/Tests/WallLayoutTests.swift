import CoreGraphics

@main
enum WallLayoutTests {
  static func main() {
    let desktop = CGSize(width: 1698, height: 913)
    let phones: [CGFloat] = [380 / 854, 480 / 854, 480 / 854, 368 / 640, 368 / 640]
    let packed = WallLayout(phones, in: desktop, equalHeight: false)
    let equal = WallLayout(phones, in: desktop, equalHeight: true)
    let area = packed.frames.reduce(CGFloat.zero) {
      $0 + $1.width * ($1.height - WallLayout.bars)
    }
    precondition(area > desktop.width * desktop.height * 0.88)
    precondition(packed.frames.prefix(3).allSatisfy { $0.height > desktop.height * 0.95 })
    precondition(packed.frames[3].minX == packed.frames[4].minX)
    precondition(equal.frames.allSatisfy { $0.height == equal.frames[0].height })
    precondition(equal.frames[0].height > 620)
    let compact = CGSize(width: 579, height: 570)
    let regular = CGSize(width: 839, height: 680)
    for size in [compact, regular, desktop] {
      for ratio: CGFloat in [9 / 16, 16 / 9, 1, 380 / 854, 854 / 380] {
        let rect = WallLayout.focusFrame(ratio: ratio, in: size)
        precondition(
          abs(rect.midX - size.width / 2) < 0.01 && abs(rect.midY - size.height / 2) < 0.01)
        precondition(abs(rect.width / (rect.height - WallLayout.footer) - ratio) < 0.001)
        precondition(abs(rect.width - size.width) < 0.01 || abs(rect.height - size.height) < 0.01)
        precondition(CGRect(origin: .zero, size: size).insetBy(dx: -0.01, dy: -0.01).contains(rect))
      }
      for count in [1, 2, 3, 4, 5, 6, 7, 9, 10, 12, 16, 25, 48] {
        for landscape in [false, true] {
          var ratios = [CGFloat](repeating: 9 / 16, count: count)
          if landscape { ratios[count / 2] = 16 / 9 }
          for mode in [false, true] {
            let wall = WallLayout(ratios, in: size, equalHeight: mode)
            precondition(wall.frames.count == count)
            if !landscape && count <= 10 { precondition(wall.height <= size.height + 0.01) }
            if count == 25 && size == regular { precondition(wall.height > size.height) }
            let canvas = CGRect(x: 0, y: 0, width: size.width, height: wall.height)
            for (index, rect) in wall.frames.enumerated() {
              precondition(canvas.insetBy(dx: -0.01, dy: -0.01).contains(rect))
              precondition(!wall.frames.prefix(index).contains(where: { $0.intersects(rect) }))
              let height = rect.height - WallLayout.bars
              precondition(height > 0 && abs(rect.width / height - ratios[index]) < 0.001)
              if mode { precondition(rect.height == wall.frames[0].height) }
            }
          }
        }
      }
    }
    checkMixedWall()
    print("PASS wall packing, equal height, compact windows, rotation, overflow and aspect ratios")
  }

  static func checkMixedWall() {
    let full = CGSize(width: 2560, height: 1500)
    var space = WallSpace(
      items: [
        WallItem(id: "first", pixels: CGSize(width: 720, height: 1280)),
        WallItem(id: "second", pixels: CGSize(width: 368, height: 640)),
        WallItem(id: "waiting", pixels: .zero),
        WallItem(id: "web", pixels: CGSize(width: 1280, height: 720), isWeb: true),
        WallItem(id: "large", pixels: CGSize(width: 2560, height: 1440), isWeb: true),
      ], size: full, scale: 2)
    let compact = space.arrange()
    precondition(compact["waiting"]!.height <= 320 + WallLayout.bars)
    precondition(compact["first"]!.width == 360 && abs(compact["second"]!.width - 360) < 0.01)
    precondition(compact["web"]!.width >= 1100 && compact["large"]!.width >= 1280)
    var live = space
    live.items[2] = WallItem(id: "ios", pixels: CGSize(width: 590, height: 1280))
    live.size = CGSize(width: 2540, height: 1290)
    let mixed = live.arrange()
    let small = mixed["web"]!
    let large = mixed["large"]!
    precondition(small.width >= 820 && large.width >= 1280)
    precondition(small.maxY + WallLayout.gap <= large.minY + 0.01)
    for item in live.items {
      let rect = mixed[item.id]!
      precondition(rect.width * live.scale + 0.01 >= item.pixels.width)
      precondition(rect.maxY <= live.size.height + 0.01)
    }
    // The simulator also sends full 3x frames. Keep both pages together
    // without letting a single high-density phone dictate every card's size.
    live.items[2] = WallItem(id: "ios", pixels: CGSize(width: 1206, height: 2622))
    for size in [CGSize(width: 1708, height: 922), CGSize(width: 2540, height: 1290)] {
      live.size = size
      let wall = live.arrange()
      let web = wall["web"]!
      let large = wall["large"]!
      precondition(abs(large.midX - web.midX) < 0.01 && large.minY > web.maxY)
      precondition(large.width >= size.width * 0.42)
      for id in ["first", "second", "ios"] {
        precondition(wall[id]!.maxX < large.minX && wall[id]!.width >= 270)
      }
    }
    live.size = CGSize(width: 1140, height: 655)
    let normal = live.arrange()
    for item in live.items.prefix(3) { precondition(normal[item.id]!.width >= 175) }
    precondition(normal["web"]!.width >= 485 && normal["large"]!.width >= 485)
    for scale in [1.0, 2.0] {
      let wide = WallSpace(items: live.items, size: CGSize(width: 5400, height: 3000), scale: scale)
      let cards = wide.arrange()
      precondition(cards["web"]!.width == 1280 && cards["large"]!.width == 2560)
      precondition(cards["first"]!.width == 720 / scale)
      let alone = WallSpace(items: [live.items[3]], size: full, scale: scale)
      precondition(alone.arrange()["web"]!.width == 1280)
    }
    for width in [920.0, 1160, 1600, 2560, 4000] {
      var scene = space
      scene.size = CGSize(width: width, height: width * 0.65)
      for style in [WallSpace.Arrangement.compact, .equalHeight, .equalWidth] {
        let cards = scene.arrange(style)
        let first = cards["first"]!
        for item in scene.items {
          let card = cards[item.id]!
          let cap =
            item.ready ? item.previewLimit(scale: scene.scale) : CGSize(width: 180, height: 320)
          precondition(
            card.width <= cap.width + 0.01 && card.height <= cap.height + 0.01 + WallLayout.bars)
          precondition(card.minX >= -0.01 && card.maxX <= width + 0.01 && card.minY >= -0.01)
          precondition(!cards.contains { $0.key != item.id && $0.value.intersects(card) })
          precondition(abs(card.width / (card.height - WallLayout.bars) - item.ratio) < 0.001)
          if style == .equalHeight { precondition(abs(card.height - first.height) < 0.01) }
          if style == .equalWidth { precondition(abs(card.width - first.width) < 0.01) }
        }
      }
    }
    var free = FreeLayout()
    free.sync(space)
    precondition(free.frames == compact)
    let web = compact["web"]!
    free.drag("web", from: web, by: CGSize(width: -3000, height: -3000), resize: false)
    let moved = free.frames["web"]!
    precondition(moved.origin == .zero && moved.size == web.size)
    free.drag("web", from: moved, by: CGSize(width: 320, height: 180), resize: true)
    let enlarged = free.frames["web"]!
    precondition(enlarged.width == web.width + 320 && enlarged.height == web.height + 180)
    precondition(free.frames["first"] == compact["first"])
    let snapshot = free.frames
    space.size = CGSize(width: 920, height: 600)
    space.items.reverse()
    space.scale = 1
    free.sync(space)
    precondition(free.frames == snapshot)
    space.items.removeFirst()
    space.items.append(WallItem(id: "extra", pixels: CGSize(width: 1280, height: 720), isWeb: true))
    free.sync(space)
    precondition(free.frames["large"] == nil && free.frames["web"] == enlarged)
    precondition(
      !snapshot.filter { $0.key != "large" }.values.contains {
        $0.intersects(free.frames["extra"]!)
      })
    space.items[0] = WallItem(id: "web", pixels: CGSize(width: 720, height: 1280))
    free.sync(space)
    let rotated = free.frames["web"]!
    precondition(rotated.origin == enlarged.origin)
    precondition(abs(rotated.height - WallLayout.bars - enlarged.width) < 0.01)
    free.arrange(in: space, .compact)
    precondition(free.frames == space.arrange())
    print(
      "PASS CSS viewport scaling, Retina readability, offline placeholder, mixed previews, free layout, rotation and alignment"
    )
  }
}
