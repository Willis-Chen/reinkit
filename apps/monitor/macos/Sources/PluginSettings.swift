import SwiftUI
import UniformTypeIdentifiers

@MainActor
final class PluginCatalog: ObservableObject {
  enum Action: String {
    case list = "pluginList"
    case install = "pluginInstall"
    case update = "pluginUpdate"
    case setEnabled = "pluginSetEnabled"
    case remove = "pluginRemove"

    var progress: String {
      switch self {
      case .list: "正在读取插件…"
      case .install: "正在安装插件…"
      case .update: "正在更新插件…"
      case .setEnabled: "正在切换插件…"
      case .remove: "正在移除插件…"
      }
    }
    var success: String? {
      switch self {
      case .list: nil
      case .install: "插件已安装"
      case .update: "插件已更新"
      case .setEnabled: "启用状态已保存"
      case .remove: "插件已移除"
      }
    }
  }

  @Published private(set) var items: [InstalledPlugin] = []
  @Published private(set) var bundledCloud = false
  @Published private(set) var restartRequired = false
  @Published private(set) var pending: Action?
  @Published private(set) var error: String?
  @Published private(set) var success: String?
  private var request: String?

  func send(_ action: Action, to fleet: Fleet, _ fields: [String: Any] = [:]) {
    guard pending == nil else { return }
    guard fleet.running else { return closed() }
    let key = UUID().uuidString
    request = key
    pending = action
    error = nil
    success = nil
    var command = fields
    command["type"] = action.rawValue
    command["request"] = key
    fleet.send(command)
  }

  func receive(_ event: Event) {
    guard let request, event.request == request else { return }
    items = event.plugins ?? []
    bundledCloud = event.bundledCloud ?? false
    restartRequired = event.restartRequired ?? false
    error = event.message
    success = error == nil ? pending?.success : nil
    self.request = nil
    pending = nil
  }

  func closed() {
    request = nil
    pending = nil
    success = nil
    error = "服务已退出，请重新打开 ReinKit Monitor。"
  }
}

struct PluginSettings: View {
  @ObservedObject var fleet: Fleet
  @ObservedObject var catalog: PluginCatalog
  @Environment(\.dismiss) private var dismiss
  @State private var spec = ""
  @State private var registry = ""
  @State private var disabled = false
  @State private var removing: InstalledPlugin?

  private var busy: Bool { catalog.pending != nil }
  private var source: String { spec.trimmingCharacters(in: .whitespacesAndNewlines) }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack(spacing: 9) {
        Image(systemName: "puzzlepiece.extension.fill").font(.title2).foregroundStyle(accent)
        Text("设置").foregroundStyle(.secondary)
        Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
        Text("插件").fontWeight(.bold)
        Spacer()
        Button {
          dismiss()
        } label: {
          Image(systemName: "xmark.circle.fill").font(.title3).foregroundStyle(.secondary)
        }
        .buttonStyle(.plain).accessibilityLabel("关闭").keyboardShortcut(.cancelAction)
        .disabled(busy)
      }.font(.title2)

      if catalog.restartRequired {
        banner("插件配置已保存，退出并重新打开 ReinKit Monitor 后生效", "arrow.clockwise.circle.fill", .orange)
      } else if catalog.bundledCloud {
        banner("当前应用包含随包内置云真机插件（优先于外置插件）", "info.circle.fill", accent)
      }

      installed.disabled(busy || !fleet.running)
      Divider()
      installation.disabled(busy || !fleet.running)
      Label("插件从本地 ~/.reinkit/plugins/ 加载，具有宿主权限，请仅安装可信来源", systemImage: "lock.shield")
        .font(.callout).foregroundStyle(.secondary)
    }
    .padding(24).frame(width: 672, height: 554, alignment: .topLeading)
    .background(Color(red: 0.12, green: 0.12, blue: 0.15)).tint(accent)
    .interactiveDismissDisabled(busy)
    .onAppear { catalog.send(.list, to: fleet) }
    .onChange(of: catalog.pending) { before, after in
      if before == .install && after == nil && catalog.error == nil {
        spec = ""
        registry = ""
        disabled = false
      }
    }
    .alert(
      "移除插件？",
      isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
      presenting: removing
    ) { plugin in
      Button("取消", role: .cancel) {}
      Button("移除", role: .destructive) {
        catalog.send(.remove, to: fleet, ["id": plugin.id])
      }
    } message: { plugin in
      Text("将移除 \(plugin.id) 的本机配置和已安装文件。源文件会保留。")
    }
  }

  private func banner(_ message: String, _ icon: String, _ color: Color) -> some View {
    Label(message, systemImage: icon).foregroundStyle(color)
      .padding(10).frame(maxWidth: .infinity, alignment: .leading)
      .background(color.opacity(0.11), in: RoundedRectangle(cornerRadius: 8))
  }

  private var installed: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("已安装插件").font(.headline)
        Text("\(catalog.items.count)").font(.callout.monospacedDigit()).foregroundStyle(.secondary)
        Spacer()
        if catalog.items.count > 1 {
          Button("全部更新") { catalog.send(.update, to: fleet) }
        }
        Button {
          catalog.send(.list, to: fleet)
        } label: {
          Label("刷新", systemImage: "arrow.clockwise")
        }.help("重新读取已安装插件")
      }
      ScrollView {
        LazyVStack(spacing: 0) {
          ForEach(catalog.items) { plugin in
            if plugin.id != catalog.items.first?.id { Divider() }
            row(plugin)
          }
        }.padding(.horizontal, 14)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .overlay {
        if catalog.items.isEmpty && !busy {
          VStack(spacing: 7) {
            Image(systemName: "puzzlepiece.extension").font(.title)
            Text(catalog.error == nil ? "尚未安装外置插件" : "未读取到外置插件").font(.headline)
            Text("在下方输入 npm 包名，或选择本地目录或 .tgz 文件。").font(.callout)
          }.foregroundStyle(.secondary)
        }
      }
      .background(.white.opacity(0.045), in: RoundedRectangle(cornerRadius: 10))
    }
  }

  private func row(_ plugin: InstalledPlugin) -> some View {
    let origin = plugin.source.local ?? plugin.source.registry ?? "npm 默认仓库"
    let package = "\(plugin.package)@\(plugin.version)"
    return HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 5) {
        HStack(spacing: 7) {
          Text(verbatim: plugin.id).font(.headline).help(plugin.id)
          ForEach(plugin.capabilities, id: \.self) { capability in
            Text(verbatim: capability)
              .font(.system(size: 10, weight: .semibold)).foregroundStyle(accent)
              .padding(.horizontal, 6).padding(.vertical, 2)
              .background(accent.opacity(0.13), in: RoundedRectangle(cornerRadius: 4))
              .fixedSize()
          }
        }
        Text(verbatim: package).font(.callout.monospaced()).help(package)
        Text(verbatim: origin).font(.caption).foregroundStyle(.secondary).help(origin)
      }.lineLimit(1).truncationMode(.middle).frame(maxWidth: .infinity, alignment: .leading)
      Toggle(
        plugin.enabled ? "已启用" : "未启用",
        isOn: Binding(
          get: { plugin.enabled },
          set: { catalog.send(.setEnabled, to: fleet, ["id": plugin.id, "enabled": $0]) }
        )
      ).toggleStyle(.switch).controlSize(.small).font(.callout)
        .foregroundStyle(plugin.enabled ? live : .secondary)
        .fixedSize().accessibilityLabel("启用 \(plugin.id)")
        .help(plugin.enabled ? "禁用插件" : "启用插件")
      Button("更新") { catalog.send(.update, to: fleet, ["id": plugin.id]) }
        .help("按原来源更新 \(plugin.id)")
      Button("移除…", role: .destructive) { removing = plugin }
        .help("移除 \(plugin.id)")
    }.padding(.vertical, 12)
  }

  private var installation: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("安装插件").font(.headline)
      Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 9) {
        GridRow {
          Text("插件来源")
          HStack {
            TextField("npm 包名、本地 .tgz 或目录路径", text: $spec)
              .accessibilityLabel("插件来源")
            Button("选择本地…", action: chooseLocal)
          }
        }
        GridRow {
          Text("Registry")
          TextField("可选，例如 https://registry.npmjs.org/", text: $registry)
            .accessibilityLabel("Registry 地址")
            .help("留空使用 npm 默认配置，请勿填写凭据。")
        }
      }.textFieldStyle(.roundedBorder)
      HStack {
        Toggle("安装后暂不启用", isOn: $disabled).toggleStyle(.checkbox)
          .help("重装同一插件时保留原启用状态。")
        Spacer()
        if let action = catalog.pending {
          ProgressView().controlSize(.small)
          Text(action.progress).foregroundStyle(.secondary)
        } else if let error = catalog.error {
          Label(error, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            .font(.callout).fixedSize(horizontal: false, vertical: true)
        } else if let success = catalog.success {
          Label(success, systemImage: "checkmark.circle.fill").foregroundStyle(live)
        }
        Button("安装", action: install).buttonStyle(.borderedProminent)
          .disabled(source.isEmpty)
      }.frame(minHeight: 32)
    }
  }

  private func install() {
    var fields: [String: Any] = ["spec": source, "disabled": disabled]
    let url = registry.trimmingCharacters(in: .whitespacesAndNewlines)
    if !url.isEmpty { fields["registry"] = url }
    catalog.send(.install, to: fleet, fields)
  }

  private func chooseLocal() {
    let panel = NSOpenPanel()
    panel.title = "选择插件目录或 .tgz 压缩包"
    panel.prompt = "选择"
    panel.canChooseDirectories = true
    panel.canChooseFiles = true
    panel.allowsMultipleSelection = false
    panel.allowedContentTypes = [.folder, UTType(filenameExtension: "tgz") ?? .gzip]
    guard panel.runModal() == .OK, let url = panel.url else { return }
    spec = url.path
  }
}
