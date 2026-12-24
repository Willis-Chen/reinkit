import SwiftUI

let accent = Color(red: 0.65, green: 0.59, blue: 1)
let live = Color(red: 0.39, green: 0.89, blue: 0.71)

struct PlatformBadge: View {
  let platform: DevicePlatform
  var body: some View {
    let color =
      platform == .web
      ? Color.orange
      : platform == .ios
        ? Color(red: 0.49, green: 0.77, blue: 1) : platform == .harmony ? accent : live
    Text(platform.title)
      .font(.system(size: 10, weight: .semibold))
      .foregroundStyle(color)
      .padding(.horizontal, 5).padding(.vertical, 2)
      .background(color.opacity(0.13), in: RoundedRectangle(cornerRadius: 4))
      .fixedSize()
  }
}

struct DeviceTitle: View {
  let device: Device
  var body: some View {
    HStack(spacing: 6) {
      PlatformBadge(platform: device.platform)
      if device.isCloud { Image(systemName: "cloud.fill").foregroundStyle(accent) }
      Text(verbatim: device.title).lineLimit(1).truncationMode(.middle)
    }
    .accessibilityElement(children: .ignore).accessibilityLabel(device.label)
    .help(device.label)
  }
}

private struct VideoView: NSViewRepresentable {
  let screen: Screen
  var pan = false
  func makeNSView(context: Context) -> Screen { screen }
  func updateNSView(_ view: Screen, context: Context) { view.panViewport = pan }
}

struct MonitorView: View {
  @ObservedObject var model: Fleet
  @Environment(\.displayScale) private var displayScale
  @State private var panelOverride: Bool?
  @State private var confirmStop = false
  @State private var showSources = false
  @State private var detailSettings = false
  private var showsPanel: Bool {
    !model.detail && !model.showsTree && (panelOverride ?? (model.tiles.count <= 1))
  }

  var body: some View {
    VStack(spacing: 0) {
      toolbar
      Divider()
      HStack(spacing: 0) {
        if showsPanel {
          panel
          Divider()
        }
        Group {
          if model.tiles.isEmpty {
            ContentUnavailableView {
              Label {
                Text("设备墙")
              } icon: {
                appIcon(size: 88)
              }
            } description: {
              Text(
                model.online.isEmpty
                  ? "添加移动设备或创建 Web 浏览器后开始投屏。"
                  : "已有 \(model.online.count) 台设备在线，选择设备开始投屏。")
            } actions: {
              Button {
                showSources = true
              } label: {
                Label("添加设备", systemImage: "plus")
              }
              .buttonStyle(.borderedProminent).controlSize(.large)
              if !model.online.isEmpty { Button("全部投屏") { model.addAll() }.controlSize(.large) }
            }
          } else {
            wall.padding(model.detail ? 0 : 10)
              .allowsHitTesting(!model.showsSwitcher && !detailSettings)
          }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
        if model.showsTree, let tile = model.selected {
          Divider()
          TreeInspector(model: tile) { model.showsTree = false }.id(tile.id)
        }
      }
    }.background(Color(red: 0.065, green: 0.067, blue: 0.09))
      .tint(accent).preferredColorScheme(.dark)
      .frame(minWidth: 900, minHeight: 650)
      .sheet(isPresented: $showSources) { DeviceSources(fleet: model) }
      .sheet(isPresented: $model.showsSettings) {
        PluginSettings(fleet: model, catalog: model.plugins)
      }
      .alert(
        "云真机",
        isPresented: Binding(
          get: { model.cloudWarning != nil }, set: { if !$0 { model.cloudWarning = nil } })
      ) {
        Button("知道了") { model.cloudWarning = nil }
      } message: {
        Text(model.cloudWarning ?? "")
      }
      .alert("停止全部 \(model.tiles.count) 台投屏？", isPresented: $confirmStop) {
        Button("取消", role: .cancel) {}
        Button("全部停止", role: .destructive) { model.stopAll() }
      } message: {
        Text(
          model.tiles.contains { $0.device.isCloud }
            ? "将断开投屏并停止续期，云真机保留至本次占用到期。" : "将断开本窗口的投屏连接。设备上的应用会继续运行。")
      }
      .onChange(of: model.detail) { detailSettings = false }
      .onChange(of: showsPanel) { model.cancelContacts() }
      .onChange(of: model.tiles.isEmpty) { if model.tiles.isEmpty { panelOverride = nil } }
  }

  private var panel: some View {
    VStack(spacing: 0) {
      deviceList
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if let warning = model.micWarning ?? model.discoveryError {
            Label(warning, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
          }
          if let tile = model.selected {
            Inspector(model: tile).id(tile.id)
          } else {
            Label("选中设备后可查看该平台的投屏设置。", systemImage: "slider.horizontal.3")
              .foregroundStyle(.secondary)
          }
        }.padding(20).frame(maxWidth: .infinity, alignment: .leading)
      }
    }.frame(width: 296).background(Color(red: 0.125, green: 0.126, blue: 0.155))
  }

  private func appIcon(size: CGFloat) -> some View {
    Image(nsImage: NSApplication.shared.applicationIconImage)
      .resizable().interpolation(.high).frame(width: size, height: size).accessibilityHidden(true)
  }

  private var sidebarButton: some View {
    let status = "\(model.liveCount) / \(model.tiles.count) 投屏中"
    let action = showsPanel ? "收起设备与设置" : "展开设备与设置"
    let warning = showsPanel ? nil : (model.micWarning ?? model.discoveryError)
    return Button {
      panelOverride = !showsPanel
      model.showsTree = false
    } label: {
      HStack(spacing: 8) {
        appIcon(size: 26)
        Text("设备墙").font(.headline)
        Text(status).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
        Image(systemName: "sidebar.left")
          .font(.system(size: 14, weight: .medium))
          .foregroundStyle(showsPanel ? accent : .secondary)
        if warning != nil {
          Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
        }
      }
      .padding(.leading, 4).padding(.trailing, 10).frame(height: 32)
      .background(
        showsPanel ? accent.opacity(0.18) : Color.white.opacity(0.07),
        in: RoundedRectangle(cornerRadius: 8)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .keyboardShortcut("i", modifiers: [.command, .option])
    .accessibilityIdentifier("monitor.deviceSidebar")
    .accessibilityLabel("设备墙，\(status)，\(action)")
    .help(warning.map { "\(action) · \($0)" } ?? action)
  }

  private var toolbar: some View {
    Group {
      if model.detail, let tile = model.selected {
        detailToolbar(tile)
      } else {
        wallToolbar
      }
    }.padding(.horizontal, 14).frame(height: 46)
  }

  private var settingsButton: some View {
    Button {
      model.showsSettings = true
    } label: {
      Image(systemName: "gearshape").font(.system(size: 15))
        .frame(width: 24, height: 26).contentShape(Rectangle())
    }
    .buttonStyle(.plain).help("设置与插件 (⌘,)")
    .accessibilityLabel("设置与插件").accessibilityIdentifier("monitor.settings")
  }

  private var wallToolbar: some View {
    HStack(spacing: 12) {
      sidebarButton
      Button {
        showSources = true
      } label: {
        Label("添加设备", systemImage: "plus")
      }.keyboardShortcut("n", modifiers: .command)
      if !model.tiles.isEmpty {
        Divider().frame(height: 18)
        Picker("布局", selection: $model.freeLayout) {
          Text("紧凑").tag(false)
          Text("自由").tag(true)
        }.labelsHidden().pickerStyle(.segmented).frame(width: 128)
          .help("紧凑模式自动排列，按可用空间缩放，网页最大按原视口显示。自由模式可拖动标题移动，拖右下角缩放。")
        if model.freeLayout {
          Menu("整理") {
            Button("自动排列") { model.arrange(.compact) }
            Button("等高排列") { model.arrange(.equalHeight) }
            Button("等宽排列") { model.arrange(.equalWidth) }
          }.fixedSize().help("重新排列全部卡片，保留自由模式")
        }
      }
      Spacer()
      if model.tiles.count > 1 {
        Toggle(
          model.broadcast ? "同步操作 \(model.tiles.count) 台" : "群控",
          isOn: Binding(get: { model.broadcast }, set: model.setBroadcast)
        )
        .toggleStyle(.switch).tint(.orange)
        .foregroundStyle(model.broadcast ? Color.orange : Color.primary)
        .disabled(!model.canBroadcast)
        .help(
          model.tiles.contains(where: { $0.isIOS || $0.isWeb })
            ? "含有 Web 或 iOS 画面时请单独操作各台设备。"
            : "将点击、拖动和滚轮按比例发送到全部设备。键盘只操作当前选中的设备。")
      }
      MCPButton(fleet: model, mcp: model.mcp)
      Button("全部停止") {
        if model.tiles.count > 1 {
          confirmStop = true
        } else {
          model.stopAll()
        }
      }.disabled(model.tiles.isEmpty)
      settingsButton
    }
  }

  private func detailToolbar(_ tile: Monitor) -> some View {
    HStack(spacing: 12) {
      Button {
        model.showGrid()
      } label: {
        Label("设备墙", systemImage: "chevron.left")
      }
      .help("返回设备墙 (Esc)").accessibilityLabel("返回设备墙")
      .keyboardShortcut(detailSettings || model.showsSwitcher ? nil : .cancelAction)
      Button {
        model.showsSwitcher.toggle()
      } label: {
        Label("切换设备", systemImage: "sidebar.left")
      }
      .keyboardShortcut("i", modifiers: [.command, .option])
      .help("展开设备列表 (⌥⌘I)").accessibilityIdentifier("monitor.deviceSwitcher")
      .popover(isPresented: $model.showsSwitcher, arrowEdge: .top) {
        DeviceSwitcher(fleet: model)
      }
      if let warning = model.micWarning ?? model.discoveryError {
        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
          .accessibilityLabel(warning).help(warning)
      }
      Spacer()
      if tile.isWeb {
        Button(model.actualWebSize ? "适应窗口" : "100%") { model.toggleWebSize() }
          .help(model.actualWebSize ? "显示完整页面" : "按原视口显示，每个 CSS 像素对应一个点")
      }
      if tile.device.platform == .android {
        RotationButton(model: tile)
        Divider().frame(height: 18)
      }
      MCPButton(fleet: model, mcp: model.mcp)
      Menu {
        Button(tile.device.stopLabel, role: .destructive) { model.remove(tile) }
        if model.tiles.count > 1 {
          Button("全部停止…", role: .destructive) { confirmStop = true }
        }
      } label: {
        Image(systemName: "ellipsis.circle").font(.system(size: 15))
      }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
        .accessibilityLabel("投屏操作").help("停止当前或全部投屏")
      settingsButton
    }.overlay {
      HStack(spacing: 10) {
        if model.tiles.count > 1 { stepButton(-1) }
        DeviceTitle(device: tile.device).font(.headline.monospaced()).frame(maxWidth: 185)
        DeviceSettingsButton(model: tile, fleet: model, presented: $detailSettings)
        if model.tiles.count > 1, let index = model.tiles.firstIndex(where: { $0 === tile }) {
          // Reserve the widest count so the next button stays under the pointer at 9 → 10.
          Text("\(model.tiles.count) / \(model.tiles.count)").hidden()
            .overlay(alignment: .trailing) { Text("\(index + 1) / \(model.tiles.count)") }
            .font(.callout.monospacedDigit()).foregroundStyle(.secondary)
          stepButton(1)
        }
      }.fixedSize()
    }
  }

  private func stepButton(_ offset: Int) -> some View {
    Button {
      step(offset)
    } label: {
      Image(systemName: offset < 0 ? "chevron.left" : "chevron.right")
        .frame(width: 16, height: 18).contentShape(Rectangle())
    }
    .accessibilityLabel(offset < 0 ? "上一台" : "下一台")
    .help(offset < 0 ? "上一台 (⌘[)" : "下一台 (⌘])")
    .keyboardShortcut(offset < 0 ? "[" : "]", modifiers: .command)
    .disabled(model.showsSwitcher || detailSettings)
  }

  private func step(_ offset: Int) {
    guard let index = model.tiles.firstIndex(where: { $0 === model.selected }) else { return }
    model.select(model.tiles[(index + offset + model.tiles.count) % model.tiles.count])
  }

  private var wall: some View {
    GeometryReader { proxy in
      let size = proxy.size
      let space = WallSpace(
        items: model.tiles.map {
          WallItem(id: $0.selected, pixels: $0.screen.videoSize, isWeb: $0.isWeb)
        },
        size: size, scale: displayScale)
      let detail = model.detail
      let free = model.freeLayout && !detail
      let frames = free ? model.placement.frames : detail ? [:] : space.arrange()
      let canvas = CGSize(
        width: max(size.width, frames.values.map(\.maxX).max() ?? 0),
        height: max(size.height, frames.values.map(\.maxY).max() ?? 0))
      ScrollView(free ? [.horizontal, .vertical] : .vertical) {
        ZStack(alignment: .topLeading) {
          ForEach(Array(model.tiles.enumerated()), id: \.element.id) { index, tile in
            let item = space.items[index]
            let rect =
              detail
              ? (model.actualWebSize && model.selected === tile
                ? CGRect(origin: .zero, size: size)
                : WallLayout.focusFrame(ratio: item.sourceRatio, in: size))
              : frames[item.id] ?? .zero
            let hidden = detail && model.selected !== tile
            let cap = !detail && !free && item.ready ? item.previewLimit(scale: displayScale) : nil
            Tile(model: tile, fleet: model, size: rect.size, previewLimit: cap)
              .frame(width: rect.width, height: rect.height)
              .offset(x: rect.minX, y: rect.minY)
              .zIndex(free && model.selected === tile ? 1 : 0)
              .opacity(hidden ? 0 : 1).allowsHitTesting(!hidden).accessibilityHidden(hidden)
          }
        }.frame(width: canvas.width, height: canvas.height, alignment: .topLeading)
          .background {
            if !detail {
              WallBackground(fleet: model, occupied: Array(frames.values))
            }
          }
      }
      .onChange(of: detail ? nil : space, initial: true) {
        if !detail { model.updateWall(space) }
      }
    }
  }

  private var deviceList: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("设备").font(.headline)
        Text("\(model.online.count) 在线").foregroundStyle(.secondary)
        Spacer()
        Button {
          showSources = true
        } label: {
          Image(systemName: "plus")
        }
        .accessibilityLabel("添加设备").help("添加设备或管理设备源")
        Button {
          model.refresh()
        } label: {
          Image(systemName: "arrow.clockwise")
        }
        .accessibilityLabel("刷新设备").keyboardShortcut("r", modifiers: .command).disabled(
          model.refreshing)
        Button("全部投屏") { model.addAll() }.disabled(model.online.isEmpty)
      }
      if model.devices.isEmpty {
        Text(model.refreshing ? "正在查找设备…" : "等待连接设备").foregroundStyle(.secondary)
      } else {
        ScrollView {
          VStack(spacing: 5) {
            ForEach(model.devices) { device in
              let tile = model.tiles.first { $0.selected == device.id }
              if device.platform == .web
                && model.devices.first(where: { $0.platform == .web })?.id == device.id
              {
                Text("共享浏览器").font(.caption).foregroundStyle(.secondary).frame(
                  maxWidth: .infinity, alignment: .leading)
              }
              HStack {
                Button {
                  if let tile, tile.connected {
                    model.select(tile)
                  } else {
                    model.add(device.id)
                  }
                } label: {
                  HStack {
                    Image(
                      systemName: tile == nil
                        ? "plus.circle" : device.platform == .web ? "macwindow" : "iphone")
                    VStack(alignment: .leading, spacing: 2) {
                      DeviceTitle(device: device)
                      if let source = device.source, source != DeviceSources.local {
                        Text(
                          source.hasPrefix("hdcd://")
                            ? "鸿蒙 Connect"
                            : source.hasPrefix("adbd://") ? "直连设备" : String(source.dropFirst(6))
                        )
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                      }
                    }.help(device.id)
                    Spacer()
                  }.contentShape(Rectangle())
                }.buttonStyle(.plain).disabled(!device.available)
                if let tile {
                  Button {
                    model.remove(tile, releaseCloud: device.isCloud)
                  } label: {
                    Image(systemName: "xmark")
                  }
                  .buttonStyle(.plain).help(device.removeLabel).accessibilityLabel(
                    device.removeLabel + " " + device.label)
                }
              }.padding(7).background(
                tile != nil && tile === model.selected ? accent.opacity(0.2) : .clear,
                in: RoundedRectangle(cornerRadius: 6))
            }
          }
        }.frame(
          height: min(
            360,
            (model.devices.contains(where: { $0.platform == .web }) ? 24 : 0) + CGFloat(
              model.devices.count) * (model.sources.isEmpty ? 36 : 52)))
      }
    }.padding(18)
  }
}

private struct Tile: View {
  @ObservedObject var model: Monitor
  @ObservedObject var fleet: Fleet
  @State private var settings = false
  let size: CGSize
  let previewLimit: CGSize?
  private var width: CGFloat { size.width }
  private var actualSize: Bool { fleet.actualWebSize && selected && model.isWeb }
  private var pictureSize: CGSize {
    let pixels = model.screen.videoSize
    guard pixels.width > 0, pixels.height > 0 else { return .zero }
    if actualSize { return pixels }
    let height = size.height - (fleet.detail ? WallLayout.footer : WallLayout.bars)
    let factor = max(
      0,
      min(
        width / pixels.width, height / pixels.height,
        (previewLimit?.width ?? .infinity) / pixels.width))
    return CGSize(width: pixels.width * factor, height: pixels.height * factor)
  }
  private var pictureInfo: String {
    let picture = pictureSize
    guard picture.width > 0 else { return "" }
    let source =
      model.isWeb ? "视口 " + model.resolution + " CSS px" : "投屏 " + model.resolution + " px"
    return "\(source) · 显示 \(Int(picture.width.rounded())) × \(Int(picture.height.rounded())) 点"
  }
  private var webScale: String {
    guard model.screen.videoSize.width > 0 else { return "" }
    return "\(Int((100 * pictureSize.width / model.screen.videoSize.width).rounded()))%"
  }
  private var free: Bool { fleet.freeLayout && !fleet.detail }
  private var selected: Bool { fleet.selected === model }
  private var highlight: Color { fleet.broadcast ? .orange : accent }
  private var shortName: String {
    if width < 230 && model.selected.hasPrefix("emulator-") {
      return String(model.selected.dropFirst("emulator-".count))
    }
    return model.device.title
  }

  private var promote: some View {
    Button {
      fleet.moveToFront(model)
    } label: {
      Label("与首台交换", systemImage: "arrow.left.to.line")
    }.disabled(fleet.tiles.first === model).help("与首台交换位置").accessibilityLabel(
      "与首台交换 " + model.device.label)
  }

  private var stop: some View {
    Button(role: .destructive) {
      fleet.remove(model)
    } label: {
      Label(model.device.stopLabel, systemImage: "stop.circle")
    }.accessibilityLabel(model.device.stopLabel + " " + model.device.label).help(
      model.device.stopLabel)
  }

  private var enlarge: some View {
    Button {
      fleet.select(model, enlarge: true)
    } label: {
      Label("放大", systemImage: "arrow.up.left.and.arrow.down.right")
    }.accessibilityLabel("放大 " + model.device.label).help("单机明细，按 Esc 返回")
  }

  private var resizeGrip: some View {
    Image(systemName: "arrow.down.right")
      .font(.system(size: 11, weight: .semibold))
      .foregroundStyle(selected ? accent : .secondary)
      .frame(width: 20, height: WallLayout.footer)
      .contentShape(Rectangle())
      .overlay { WallHandle(fleet: fleet, tile: model, resize: true) }
      .accessibilityLabel("调整大小 " + model.device.label)
      .help("拖动右下角等比缩放此卡片")
  }

  private var header: some View {
    let warning = model.rotationError ?? model.inputError ?? (model.connected ? model.warning : nil)
    let canPromote = !free && fleet.tiles.first !== model
    let inlinePromote = canPromote && width >= 176
    let inlineEnlarge = width >= 132
    return HStack(spacing: width < 110 ? 1 : 3) {
      if width >= 126 {
        Circle().fill(model.phase == .live ? live : Color.secondary).frame(width: 6, height: 6)
      }
      HStack(spacing: 4) {
        if free && width >= 168 {
          Image(systemName: "arrow.up.and.down.and.arrow.left.and.right")
            .font(.system(size: 10)).foregroundStyle(.secondary)
        }
        Group {
          if width >= 242 {
            DeviceTitle(device: model.device).font(
              .system(size: 12, weight: .medium, design: .monospaced))
          } else {
            VStack(alignment: .leading, spacing: 0) {
              Text(model.device.platform.title).font(.system(size: 10, weight: .semibold))
                .foregroundStyle(model.isIOS ? Color.cyan : live)
              Text(verbatim: shortName).font(.system(size: 11, design: .monospaced))
            }.lineLimit(1).truncationMode(.middle).minimumScaleFactor(0.75)
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .contentShape(Rectangle())
      }
      .contentShape(Rectangle())
      .overlay { WallHandle(fleet: fleet, tile: model, resize: false) }
      .accessibilityElement(children: .ignore).accessibilityAddTraits(.isButton)
      .accessibilityLabel(model.device.label).accessibilityAction { fleet.select(model) }
      .accessibilityValue(pictureInfo)
      .help(
        [model.device.label, pictureInfo].filter { !$0.isEmpty }.joined(separator: " · ")
          + (free ? " · 拖动标题移动，双击放大" : " · 拖至另一台交换，双击放大"))
      if width >= 155 {
        if let warning {
          Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            .accessibilityLabel(warning).help(warning)
        } else if !model.touchEnabled || !model.touchSupported {
          Image(systemName: "eye").help("仅观看")
        }
      }
      DeviceSettingsButton(model: model, fleet: fleet, presented: $settings)
        .overlay(alignment: .topTrailing) {
          if width < 155 && (warning != nil || !model.touchEnabled || !model.touchSupported) {
            Circle().fill(warning == nil ? accent : .orange).frame(width: 6, height: 6)
              .allowsHitTesting(false).accessibilityLabel(warning ?? "仅观看")
          }
        }
      if inlinePromote { promote.buttonStyle(IconButtonStyle()) }
      if inlineEnlarge { enlarge.buttonStyle(IconButtonStyle()) }
      Menu {
        Group {
          if !inlineEnlarge { enlarge }
          if canPromote && !inlinePromote { promote }
          if !inlineEnlarge || (canPromote && !inlinePromote) { Divider() }
          stop
        }.labelStyle(.titleAndIcon)
      } label: {
        Image(systemName: "ellipsis").frame(width: 20, height: 24).contentShape(Rectangle())
      }
      .menuStyle(.borderlessButton).menuIndicator(.hidden).tint(.primary).fixedSize()
      .accessibilityLabel("更多操作 " + model.device.label).help("更多操作")
    }.labelStyle(.iconOnly).buttonStyle(.plain).font(.system(size: 12))
      .padding(.horizontal, width < 110 ? 4 : 7).frame(height: WallLayout.header)
      .background(
        (selected || fleet.broadcast) ? highlight.opacity(0.17) : Color.white.opacity(0.07))
  }
  var body: some View {
    VStack(spacing: 0) {
      if !fleet.detail { header }
      if model.isWeb {
        WebNavigation(
          model: model, width: width, scale: webScale,
          info: pictureInfo + (actualSize ? " · 按住 ⌥ 滚动平移预览" : "")
        ) {
          if fleet.detail { fleet.showGrid() } else { fleet.select(model, enlarge: true) }
        }
      }
      ZStack {
        Color.black
        if model.isWeb {
          // Keep the navigation bar fixed and retain the same video surface when zooming.
          ScrollView(actualSize ? [.horizontal, .vertical] : []) {
            VideoView(screen: model.screen, pan: actualSize)
              .frame(width: pictureSize.width, height: pictureSize.height)
          }
          .defaultScrollAnchor(.center)
          .frame(maxWidth: pictureSize.width, maxHeight: pictureSize.height)
        } else {
          VideoView(screen: model.screen)
            .frame(maxWidth: previewLimit?.width, maxHeight: previewLimit?.height)
        }
        if let error = model.installMessage ?? model.inputError ?? model.rotationError {
          VStack {
            HStack {
              let success = model.installMessage != nil && !model.installFailed
              Label(
                error,
                systemImage: success ? "checkmark.circle.fill" : "exclamationmark.triangle.fill"
              )
              .foregroundStyle(success ? live : .orange).fixedSize(
                horizontal: false, vertical: true)
              Button {
                if model.installMessage != nil {
                  model.installMessage = nil
                } else if model.inputError != nil {
                  model.inputError = nil
                } else {
                  model.rotationError = nil
                }
              } label: {
                Image(systemName: "xmark")
              }.accessibilityLabel("关闭提示")
            }.padding(10).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 8))
            Spacer()
          }.padding(12)
        } else if model.showInputMethodNotice {
          Label("正在切换到 ReinKit 输入法", systemImage: "keyboard")
            .font(.callout).padding(8).background(
              .regularMaterial, in: RoundedRectangle(cornerRadius: 8)
            )
            .frame(maxHeight: .infinity, alignment: .top).padding(12)
            .allowsHitTesting(false)
            .task {
              try? await Task.sleep(for: .seconds(3))
              if !Task.isCancelled { model.showInputMethodNotice = false }
            }
        }
        if model.busy {
          if model.isWeb && model.tabs.isEmpty, let message = model.warning {
            Text(message).foregroundStyle(.secondary)
          } else if model.device.isCloud && model.phase == .connecting {
            ProgressView(model.warning ?? "正在连接云真机…").font(.callout)
              .multilineTextAlignment(.center).padding(12)
          } else if model.device.needsRuntime == true && model.phase == .connecting {
            ProgressView("正在准备 iOS 控制服务…").foregroundStyle(.white).font(.callout)
          } else {
            ProgressView()
          }
        }
        if !model.connected {
          VStack {
            Text(model.warning ?? "已停止").multilineTextAlignment(.center).font(.callout)
            Button("重连") { fleet.add(model.selected, quality: model.quality) }
              .disabled(!fleet.online.contains { $0.id == model.selected })
          }.padding(8)
        }
      }
      .overlay(alignment: .bottomTrailing) {
        if model.isWeb && free { resizeGrip }
      }
      if !model.isWeb {
        HStack(spacing: 0) {
          DeviceActions(model: model, fleet: fleet, width: width - (free ? 20 : 0))
          if free { resizeGrip }
        }.background(Color(red: 0.135, green: 0.14, blue: 0.17))
      }
    }
    .background(Color(red: 0.065, green: 0.067, blue: 0.09))
    .clipShape(RoundedRectangle(cornerRadius: fleet.detail ? 0 : 7))
    .overlay(
      RoundedRectangle(cornerRadius: 7)
        .strokeBorder(
          fleet.detail ? .clear : (selected || fleet.broadcast ? highlight : .white.opacity(0.12)),
          lineWidth: selected || fleet.broadcast ? 1.5 : 1
        )
        .allowsHitTesting(false))
  }
}
