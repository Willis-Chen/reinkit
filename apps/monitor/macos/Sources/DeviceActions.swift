import SwiftUI
import UniformTypeIdentifiers

struct DeviceActions: View {
  @ObservedObject var model: Monitor
  @ObservedObject var fleet: Fleet
  let width: CGFloat
  @State private var file: URL?
  @State private var stream = ""
  @State private var replace = false
  @State private var testOnly = false
  @State private var package = ""

  private var ready: Bool {
    model.phase == .live && !model.installing && !model.rotating
  }

  private var fileType: String {
    model.isIOS ? "app" : model.isHarmony ? "hap" : "apk"
  }

  private var treeOpen: Bool { fleet.showsTree && fleet.selected === model }
  private var deviceLabel: String { model.device.label }

  var body: some View {
    HStack(spacing: 0) {
      if !model.isIOS {
        key("back", "返回", "chevron.backward", "")
      }
      key("home", "Home", "house", "返回主屏幕")
      key("recents", "最近活动", "rectangle.on.rectangle", "从底边上滑并停留")
      Divider().frame(height: 14)
      Menu {
        Group {
          treeButton
          installButton
          if model.keys.contains("power") {
            Divider()
            key("power", "电源", "power", "短按侧边键")
          }
        }.labelStyle(.titleAndIcon)
      } label: {
        Image(systemName: "ellipsis").frame(maxWidth: .infinity, minHeight: WallLayout.footer - 2)
          .contentShape(Rectangle())
      }.menuStyle(.borderlessButton).menuIndicator(.hidden)
        .accessibilityLabel("更多设备操作 " + deviceLabel).help("更多设备操作")
    }
    .font(.system(size: width < 146 ? 11 : 13, weight: .medium))
    .labelStyle(.iconOnly).buttonStyle(DeviceActionStyle())
    .padding(.horizontal, width < 146 ? 1 : 4)
    .frame(maxWidth: model.isIOS ? 168 : 216)
    .frame(maxWidth: .infinity)
    .frame(height: WallLayout.footer)
    .background(Color(red: 0.135, green: 0.14, blue: 0.17))
    .overlay(alignment: .top) { Divider() }
    .sheet(isPresented: Binding(get: { file != nil }, set: { if !$0 { file = nil } })) {
      if let file { confirmation(file) }
    }
  }

  private var treeButton: some View {
    Button {
      if treeOpen {
        fleet.showsTree = false
      } else {
        fleet.select(model)
        if !fleet.showsTree { fleet.showsTree = true }
      }
    } label: {
      symbol("UI 树", "list.bullet.indent").foregroundStyle(treeOpen ? accent : Color.primary)
    }.accessibilityLabel("UI 树 " + deviceLabel)
      .disabled(!ready && !treeOpen).help(treeOpen ? "关闭 UI 树" : "查看此设备的 UI 树")
  }

  private var installButton: some View {
    Button(action: pickPackage) {
      symbol(
        model.installing ? "安装中…" : "安装应用", model.installing ? "hourglass" : "square.and.arrow.down"
      )
    }.disabled(!ready)
      .accessibilityLabel("安装应用 " + deviceLabel)
      .help("选择 .\(fileType) 安装到这台设备")
  }

  private func symbol(_ title: String, _ icon: String) -> some View {
    Label(title, systemImage: icon)
      .frame(maxWidth: .infinity, minHeight: WallLayout.footer - 2)
      .contentShape(Rectangle())
  }

  private func key(_ key: String, _ title: String, _ icon: String, _ gesture: String) -> some View {
    let available = model.keys.contains(key)
    let hint =
      !available
      ? "当前会话不支持" : (model.isIOS ? gesture : "仅操作此设备")
    return Button {
      fleet.select(model)
      model.navigate(key)
    } label: {
      symbol(title, icon)
    }.disabled(!available || !ready || !model.touchEnabled)
      .accessibilityLabel(title + " " + deviceLabel)
      .accessibilityIdentifier("monitor.key.\(model.id).\(key)")
      .help(title + " · " + hint)
  }

  private func pickPackage() {
    guard let current = model.screen.stream, ready else { return }
    fleet.cancelContacts()
    fleet.select(model)
    let panel = NSOpenPanel()
    panel.title = "安装应用到 " + model.device.title
    panel.prompt = "选择"
    panel.allowsMultipleSelection = false
    panel.canChooseDirectories = false
    panel.treatsFilePackagesAsDirectories = false
    panel.allowedContentTypes =
      model.isIOS ? [.applicationBundle] : [UTType(filenameExtension: fileType) ?? .data]
    guard panel.runModal() == .OK, let url = panel.url, url.pathExtension.lowercased() == fileType,
      fleet.selected === model, current == model.screen.stream
    else { return }
    stream = current
    replace = false
    testOnly = false
    package = ""
    file = url
  }

  private func confirmation(_ url: URL) -> some View {
    VStack(alignment: .leading, spacing: 16) {
      Label("安装应用", systemImage: "shippingbox").font(.title2.bold())
      VStack(alignment: .leading, spacing: 8) {
        Text(verbatim: url.lastPathComponent).font(.headline).lineLimit(2)
        DeviceTitle(device: model.device)
        Text(verbatim: model.device.identifier).font(.caption.monospaced()).textSelection(.enabled)
      }.padding(14).frame(maxWidth: .infinity, alignment: .leading)
        .background(.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
      if model.isIOS {
        Text("请选择为该设备构建的 .app。安装可能更新同名应用。").foregroundStyle(.secondary)
      } else {
        Toggle("允许覆盖安装", isOn: $replace)
        if !model.isHarmony {
          Toggle("允许安装测试包", isOn: $testOnly)
          TextField("Android 包名（留空由本机 SDK 读取）", text: $package)
        }
      }
      HStack {
        Spacer()
        Button("取消") { file = nil }.keyboardShortcut(.cancelAction)
        Button("安装") {
          model.install(url, stream: stream, package: package, replace: replace, testOnly: testOnly)
          file = nil
        }.buttonStyle(.borderedProminent).disabled(!ready || model.screen.stream != stream)
      }
    }.padding(22).frame(width: 396)
  }
}

private struct DeviceActionStyle: ButtonStyle {
  @Environment(\.isEnabled) private var enabled
  @State private var hovered = false

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .background(
        Color.white.opacity(enabled ? (configuration.isPressed ? 0.2 : hovered ? 0.1 : 0) : 0),
        in: RoundedRectangle(cornerRadius: 4)
      )
      .opacity(enabled ? 1 : 0.36)
      .onHover { hovered = $0 }
  }
}
