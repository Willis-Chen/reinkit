import Network
import SwiftUI

struct DeviceSources: View {
  static let local = "adb://127.0.0.1:5037"
  @ObservedObject var fleet: Fleet
  @ObservedObject private var catalog: CloudCatalog
  @State private var showCloud = false
  init(fleet: Fleet) {
    self.fleet = fleet
    self.catalog = fleet.cloud
  }
  private var locked: Bool { fleet.creatingWeb || catalog.adding != nil }
  @State private var platform = DevicePlatform.android
  @State private var direct = false
  @State private var web = WebConfiguration()
  @State private var closing: Device?
  private var kind: String {
    platform == .harmony ? (direct ? "hdcd" : "hdc") : (direct ? "adbd" : "adb")
  }
  private var hint: String {
    switch kind {
    case "adbd": "填写设备的 adbd 地址，直接连接，不加入本机 ADB Server。"
    case "hdc": "填写本机或远程 HDC Server 地址，连接仅在本次运行中保留。"
    case "hdcd": "填写无线调试地址，通过本机 HDC Server 连接。"
    default: "自动检测本机 ADB。其他服务器地址会保存在本机，请仅添加可信地址。"
    }
  }
  private var placeholder: String {
    switch kind {
    case "adbd": "192.0.2.1:5555"
    case "hdc": "127.0.0.1:8710"
    case "hdcd": "192.0.2.20:39002"
    default: "192.0.2.1:5037"
    }
  }
  private var devices: [Device] { fleet.devices.filter { $0.platform == platform && !$0.isCloud } }
  private var sources: [String] {
    ([Self.local] + fleet.sources).filter { $0.hasPrefix(platform == .harmony ? "hdc" : "adb") }
  }
  @State private var input = ""
  @Environment(\.dismiss) private var dismiss

  private var source: String? {
    let text = input.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard text.wholeMatch(of: #/([a-z0-9_.-]+|\[[a-f0-9:]+\]):[1-9][0-9]{0,4}/#) != nil,
      let number = text.split(separator: ":").last, let port = UInt16(number), port > 0
    else { return nil }
    if text.hasPrefix("["), let end = text.firstIndex(of: "]"),
      IPv6Address(String(text[text.index(after: text.startIndex)..<end])) == nil
    {
      return nil
    }
    if platform == .harmony && (text.first == "-" || (direct && text.utf8.count > 32)) {
      return nil
    }
    return kind + "://" + text
  }
  private var duplicate: Bool {
    guard let source else { return false }
    return source == Self.local || fleet.sources.contains(source)
  }
  private func add() {
    guard let source, !duplicate else { return }
    fleet.setSources(fleet.sources + [source])
    input = ""
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      HStack {
        Text("添加设备").font(.title2.bold())
        Spacer()
        Button {
          if showCloud { catalog.load(fleet, page: catalog.page) } else { fleet.refresh() }
        } label: {
          Label("刷新", systemImage: "arrow.clockwise")
        }.disabled(
          showCloud ? (locked || catalog.loading || catalog.login != nil) : fleet.refreshing)
        Button {
          dismiss()
        } label: {
          Image(systemName: "xmark.circle.fill").font(.title3).foregroundStyle(.secondary)
        }.buttonStyle(.plain).accessibilityLabel("关闭").keyboardShortcut(.cancelAction).disabled(
          locked)
      }
      HStack(spacing: 4) {
        ForEach([DevicePlatform.android, .ios, .harmony, .web], id: \.self) { item in
          let count = fleet.online.filter { $0.platform == item && !$0.isCloud }.count
          let selected = item == platform && !showCloud
          Button {
            showCloud = false
            platform = item
          } label: {
            HStack(spacing: 7) {
              Text(item.title).fontWeight(.medium)
              Text("\(count)").font(.caption.monospacedDigit().bold())
                .foregroundStyle(selected ? accent : .secondary)
                .padding(.horizontal, 6).frame(minHeight: 17)
                .background(.white.opacity(0.08), in: Capsule())
            }
            .frame(maxWidth: .infinity, minHeight: 30)
            .background(
              selected ? .white.opacity(0.13) : .clear, in: RoundedRectangle(cornerRadius: 7)
            )
            .contentShape(Rectangle())
          }.buttonStyle(.plain).accessibilityLabel("\(item.title)，\(count) 台在线")
            .accessibilityAddTraits(selected ? .isSelected : [])
        }
        if fleet.cloudAvailable {
          Button {
            showCloud = true
          } label: {
            Label("云真机", systemImage: "cloud").fontWeight(.medium)
              .foregroundStyle(showCloud ? accent : .primary)
              .frame(maxWidth: .infinity, minHeight: 30)
              .background(
                showCloud ? .white.opacity(0.13) : .clear, in: RoundedRectangle(cornerRadius: 7)
              )
              .contentShape(Rectangle())
          }.buttonStyle(.plain).accessibilityAddTraits(showCloud ? .isSelected : [])
        }
      }.padding(4).background(.black.opacity(0.18), in: RoundedRectangle(cornerRadius: 10))
        .disabled(locked)
        .onChange(of: platform) {
          direct = false
          input = ""
        }

      if showCloud {
        CloudPicker(fleet: fleet, catalog: catalog)
      } else {
        if platform == .web {
          WebCreation(fleet: fleet, draft: $web)
          Divider()
        }
        VStack(alignment: .leading, spacing: 10) {
          HStack {
            Text("已发现").font(.headline)
            Text("\(devices.filter(\.available).count) 台在线").foregroundStyle(.secondary)
          }
          ScrollView {
            LazyVStack(spacing: 3) {
              ForEach(devices) { device in
                deviceRow(device)
              }
            }.padding(6)
          }.frame(height: platform == .ios ? 290 : platform == .web ? 104 : 156)
            .overlay {
              if devices.isEmpty {
                VStack(spacing: 8) {
                  Image(
                    systemName: platform == .web ? "macwindow" : "iphone.radiowaves.left.and.right"
                  ).font(.title)
                  Text(fleet.refreshing ? "正在查找设备…" : "暂未发现 \(platform.title) 设备")
                }.foregroundStyle(.secondary)
              }
            }
            .background(.white.opacity(0.045), in: RoundedRectangle(cornerRadius: 10))
        }
        if platform == .ios {
          Label("打开 iOS 模拟器后会自动出现在上方。USB iPhone 需先启动 ReinKit Runner。", systemImage: "info.circle")
            .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            .frame(maxHeight: .infinity, alignment: .top)
        } else if platform != .web {
          connection
          Divider()
          ScrollView {
            VStack(spacing: 10) {
              ForEach(sources, id: \.self) { item in sourceRow(item) }
              if platform == .android, fleet.localAdbStopped, let error = fleet.adbError {
                HStack {
                  Text(error).foregroundStyle(.orange)
                  if fleet.adbMissing {
                    Link(
                      "下载平台工具",
                      destination: URL(
                        string: "https://developer.android.com/tools/releases/platform-tools")!)
                  }
                  Spacer()
                }.font(.callout)
              }
            }
          }.frame(maxHeight: .infinity)
        }
      }
    }.padding(24).frame(
      width: fleet.cloudAvailable ? 640 : 568, height: showCloud || platform == .web ? 584 : 536,
      alignment: .topLeading
    )
    .interactiveDismissDisabled(locked)
    .onChange(of: catalog.completed) { if catalog.completed { dismiss() } }
    .onChange(of: fleet.cloudAvailable) { if !fleet.cloudAvailable { showCloud = false } }
    .onChange(of: fleet.creatingWeb) { before, after in
      if before && !after && fleet.webError == nil { dismiss() }
    }
    .alert(
      "关闭这个浏览器？",
      isPresented: Binding(get: { closing != nil }, set: { if !$0 { closing = nil } }),
      presenting: closing
    ) { device in
      Button("取消", role: .cancel) {}
      Button("关闭浏览器", role: .destructive) { fleet.closeWeb(device.id) }
    } message: { device in
      Text(device.label + " 的所有标签页都将关闭，未保存的内容会丢失。")
    }
    .background(Color(red: 0.12, green: 0.12, blue: 0.15)).tint(accent)
    .onAppear {
      fleet.clearWebError()
      showCloud =
        fleet.cloudAvailable && (fleet.selected?.device.isCloud == true || fleet.online.isEmpty)
      platform = fleet.selected?.device.platform ?? fleet.online.first?.platform ?? .android
    }
  }

  private func deviceRow(_ device: Device) -> some View {
    let showing = fleet.tiles.contains { $0.selected == device.id && $0.connected }
    return HStack(spacing: 12) {
      Image(systemName: device.platform == .web ? "macwindow" : "iphone").font(.title2)
        .foregroundStyle(
          device.available ? live : .secondary
        )
        .frame(width: 26)
      VStack(alignment: .leading, spacing: 3) {
        Text(
          verbatim: device.platform == .web
            ? device.title : device.platform == .ios ? device.model ?? device.title : device.serial
        ).font(
          .headline)
        Text(
          verbatim: device.platform == .web
            ? (fleet.ownedWeb.contains(device.id) ? "本窗口创建" : "外部共享")
            : device.platform == .ios
              ? device.identifier
              : [device.model, device.source].compactMap { $0 }.joined(separator: " · ")
        )
        .font(.caption.monospaced()).foregroundStyle(.secondary)
      }.lineLimit(1).truncationMode(.middle).help(device.label)
      Spacer()
      if fleet.ownedWeb.contains(device.id) {
        Button("关闭浏览器") { closing = device }.disabled(fleet.creatingWeb)
      }
      if device.available {
        Button(showing ? "定位" : "投屏") {
          fleet.add(device.id)
          dismiss()
        }.buttonStyle(.borderedProminent).tint(showing ? .gray : accent)
          .accessibilityLabel((showing ? "定位 " : "投屏 ") + device.label)
      } else {
        Text(device.state == "unauthorized" ? "未授权" : "离线").foregroundStyle(.orange)
      }
    }.padding(.horizontal, 8).frame(height: 44)
  }

  private var connection: some View {
    VStack(alignment: .leading, spacing: 9) {
      Text("添加连接").font(.headline)
      HStack(spacing: 8) {
        Picker("连接方式", selection: $direct) {
          Text(platform == .harmony ? "HDC Server" : "ADB Server").tag(false)
          Text(platform == .harmony ? "鸿蒙 Connect" : "直连设备").tag(true)
        }.labelsHidden().frame(width: 128).onChange(of: direct) { input = "" }
        TextField(placeholder, text: $input).textFieldStyle(.roundedBorder)
          .font(.body.monospaced()).onSubmit { add() }.accessibilityLabel("主机名或 IP 和端口")
        Button("连接") { add() }.buttonStyle(.borderedProminent).disabled(source == nil || duplicate)
      }.controlSize(.large)
      let invalid = !input.isEmpty && source == nil
      Text(duplicate ? "此地址已添加。" : invalid ? "请输入主机名或 IP 和端口，IPv6 地址请加方括号。" : hint)
        .foregroundStyle(duplicate || invalid ? Color.orange : Color.secondary).font(.callout)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func sourceRow(_ item: String) -> some View {
    let direct = item.hasPrefix("adbd://") || item.hasPrefix("hdcd://")
    let failed = fleet.failedSources.contains(item)
    let unauthorized =
      direct && devices.contains { $0.source == item && $0.state == "unauthorized" }
    let address = String(item.dropFirst(direct ? 7 : 6))
    return HStack(spacing: 9) {
      Image(systemName: direct ? "iphone" : "server.rack").foregroundStyle(.secondary)
        .frame(width: 18)
      Text(item == Self.local ? "本机 ADB" : direct ? "直连" : platform == .android ? "ADB" : "HDC")
        .font(.callout.weight(.medium))
      Text(verbatim: address).font(.callout.monospaced()).lineLimit(1).truncationMode(.middle)
        .foregroundStyle(.secondary).help(address)
      Spacer()
      if item == Self.local && fleet.localAdbStopped {
        Text("ADB 未启动").foregroundStyle(.orange)
        Button(fleet.startingAdb ? "启动中…" : "启动 ADB") { fleet.startLocalAdb() }
          .disabled(fleet.startingAdb || !fleet.running).accessibilityIdentifier("android.startAdb")
      } else if failed || unauthorized {
        Text(failed ? "无法连接" : "未授权").foregroundStyle(.orange)
      } else {
        Text("\(devices.filter { $0.source == item && $0.available }.count) 在线").foregroundStyle(
          .secondary)
      }
      if item != Self.local {
        Button {
          fleet.setSources(fleet.sources.filter { $0 != item })
        } label: {
          Image(systemName: "minus.circle")
        }
        .buttonStyle(IconButtonStyle()).help("移除设备源并断开对应投屏").accessibilityLabel("移除 " + item)
      }
    }.frame(height: 24)
  }
}
