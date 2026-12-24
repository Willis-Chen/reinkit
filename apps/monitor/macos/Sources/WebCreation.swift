import SwiftUI

struct WebConfiguration: Equatable {
  var url = ProcessInfo.processInfo.environment["REINKIT_WEB_DEMO_URL"] ?? ""
  var engine = "chromium"
  var width = "1280"
  var height = "720"
  var origins = ""
  var restricted = false
  var headed = false
  var takeover = true
  var text = true

  private var address: String { url.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var allowed: [String] {
    origins.split(whereSeparator: { $0.isWhitespace || $0 == "," || $0 == "，" }).map(String.init)
  }
  private func valid(_ input: String, origin: Bool = false) -> Bool {
    guard let parts = URLComponents(string: input), let scheme = parts.scheme?.lowercased(),
      ["http", "https"].contains(scheme), parts.host?.isEmpty == false,
      parts.user == nil, parts.password == nil
    else { return false }
    return !origin
      || (["", "/"].contains(parts.path) && parts.query == nil && parts.fragment == nil)
  }
  var problem: String? {
    if !address.isEmpty && !valid(address) { return "请输入完整的 HTTP 或 HTTPS 地址，不含账号密码。" }
    guard let w = Int(width), let h = Int(height), (2...8192).contains(w), (2...8192).contains(h)
    else {
      return "宽、高均需填写 2 到 8192 的整数。"
    }
    if restricted && !allowed.allSatisfy({ valid($0, origin: true) }) {
      return "额外来源只填协议、主机和端口，多项用逗号分隔。"
    }
    return nil
  }
  var command: [String: Any]? {
    guard !address.isEmpty, problem == nil, let w = Int(width), let h = Int(height) else {
      return nil
    }
    return [
      "type": "webCreate", "url": address, "engine": engine, "width": w, "height": h,
      "mode": restricted ? "restricted" : "public", "origins": restricted ? allowed : [],
      "takeover": takeover, "text": takeover && text, "headed": headed,
    ]
  }
}

struct WebCreation: View {
  @ObservedObject var fleet: Fleet
  @Binding var draft: WebConfiguration
  private let sizes = [
    (1280, 720), (1440, 900), (1920, 1080), (2560, 1440), (3840, 2160), (390, 844),
  ]
  private var preset: String {
    sizes.contains { String($0.0) == draft.width && String($0.1) == draft.height }
      ? "\(draft.width) × \(draft.height)" : "自定义"
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text("创建浏览器").font(.headline)
        Spacer()
        Picker("浏览器引擎", selection: $draft.engine) {
          Text("Chromium").tag("chromium")
          Text("Firefox").tag("firefox")
          Text("WebKit").tag("webkit")
        }.labelsHidden().pickerStyle(.segmented).frame(width: 285)
      }
      Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 10) {
        GridRow {
          Text("起始网址")
          TextField("https://example.com", text: $draft.url).accessibilityLabel("起始网址")
            .accessibilityIdentifier("web.url")
        }
        GridRow {
          Text("视口尺寸")
          HStack(spacing: 8) {
            Menu(preset) {
              ForEach(sizes.indices, id: \.self) { index in
                let size = sizes[index]
                Button(String(size.0) + " × " + String(size.1)) {
                  draft.width = String(size.0)
                  draft.height = String(size.1)
                }
              }
            }.menuStyle(.borderlessButton).tint(.primary)
              .padding(.horizontal, 8).frame(width: 132, height: 26)
              .background(.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
              .accessibilityLabel("预设分辨率")
            TextField("宽", text: $draft.width).frame(width: 78).accessibilityLabel("视口宽度")
              .accessibilityIdentifier("web.width")
            Text("×").foregroundStyle(.secondary)
            TextField("高", text: $draft.height).frame(width: 78).accessibilityLabel("视口高度")
              .accessibilityIdentifier("web.height")
            Text("CSS px").foregroundStyle(.secondary)
          }.monospacedDigit()
        }
        GridRow {
          Text("访问范围")
          HStack(spacing: 10) {
            Picker("访问范围", selection: $draft.restricted) {
              Text("普通浏览").tag(false)
              Text("受限浏览").tag(true)
            }.labelsHidden().pickerStyle(.segmented).frame(width: 174)
            if draft.restricted {
              TextField("额外来源，可用逗号分隔", text: $draft.origins).accessibilityLabel("额外授权来源")
                .help("仅允许起始来源和列出的来源，例如 https://cdn.example.com")
            } else {
              Text("允许公网跳转和跨站资源").font(.callout).foregroundStyle(.secondary)
                .help("本机和内网仅允许起始网址的来源。")
            }
          }
        }
      }.textFieldStyle(.roundedBorder).controlSize(.large)
      HStack(spacing: 22) {
        Toggle("选中时接管", isOn: $draft.takeover)
          .onChange(of: draft.takeover) { if !draft.takeover { draft.text = false } }
        Toggle("允许文本输入", isOn: $draft.text).disabled(!draft.takeover)
        Toggle("显示浏览器窗口", isOn: $draft.headed)
      }.toggleStyle(.checkbox)
      HStack(spacing: 12) {
        if let problem = draft.problem ?? fleet.webError {
          Text(problem).foregroundStyle(.orange)
        } else {
          Text("首次使用会按需下载引擎和 FFmpeg。同一账号可观看未遮罩画面。\n退出 Monitor 会关闭本窗口创建的浏览器。").foregroundStyle(
            .secondary)
        }
        Spacer(minLength: 0)
        if fleet.creatingWeb { ProgressView().controlSize(.small) }
        Button(fleet.creatingWeb ? "准备中…" : "创建并投屏") {
          fleet.createWeb(draft)
        }.buttonStyle(.borderedProminent).controlSize(.large).keyboardShortcut(.defaultAction)
          .disabled(draft.command == nil || !fleet.running).accessibilityIdentifier("web.create")
      }.font(.callout).frame(minHeight: 38)
    }.disabled(fleet.creatingWeb).onChange(of: draft) { fleet.clearWebError() }
  }
}
