import SwiftUI

@MainActor
final class MCPController: ObservableObject {
  enum State { case stopped, starting, serving, stopping }
  @Published private(set) var state = State.stopped
  @Published var selection: Set<String> = []
  @Published var allowControl = true
  @Published var allowText = false
  @Published var allowImage = false
  @Published var codex = false
  @Published var claude = false
  @Published private(set) var registering = false
  @Published private(set) var status = ""
  @Published private(set) var registration = ""
  private var server: Process?
  private var control: Pipe?
  private var completion: (() -> Void)?

  private var node: URL {
    Bundle.main.executableURL!.deletingLastPathComponent().appendingPathComponent("node")
  }
  private func script(_ name: String) -> String {
    Bundle.main.resourceURL!.appendingPathComponent("node_modules/@reinkit/agent/dist/\(name).js")
      .path
  }

  var config: String {
    let entry: [String: Any] = ["command": node.path, "args": [script("relay")]]
    let bytes = try? JSONSerialization.data(
      withJSONObject: ["mcpServers": ["reinkit-monitor": entry]],
      options: [.prettyPrinted, .withoutEscapingSlashes])
    return bytes.flatMap { String(data: $0, encoding: .utf8) } ?? ""
  }

  private func process(_ name: String, _ args: [String], _ output: Pipe) -> Process {
    let child = Process()
    child.executableURL = node
    child.arguments = [script(name)] + args
    child.environment = ProcessInfo.processInfo.environment.filter {
      !["NODE_OPTIONS", "NODE_PATH"].contains($0.key)
    }
    child.currentDirectoryURL = Bundle.main.resourceURL
    child.standardOutput = output
    return child
  }

  func start() {
    guard state == .stopped, !selection.isEmpty else { return }
    let input = Pipe()
    let output = Pipe()
    var args = [allowControl ? (allowText ? "--text" : "--control") : "--view"]
    if allowImage { args.append("--image") }
    let child = process("server", args + ["--targets-stdin"], output)
    if allowImage {
      let path = child.environment?["PATH"] ?? "/usr/bin:/bin"
      child.environment?["PATH"] = path + ":/opt/homebrew/bin:/usr/local/bin"
    }
    child.environment?["REINKIT_IOS_SIMULATOR_RUNTIME"] = Bridge.simulatorRuntime
    child.standardInput = input
    child.terminationHandler = { [weak self] child in
      DispatchQueue.main.async {
        guard let self, self.server === child else { return }
        self.status =
          self.state == .stopping && child.terminationStatus == 0
          ? "已关闭所有 MCP 连接。" : "服务退出，请检查设备状态或是否已有服务在运行。"
        self.server = nil
        self.control = nil
        self.state = .stopped
        self.completion?()
        self.completion = nil
      }
    }
    do {
      let targets = try JSONSerialization.data(withJSONObject: selection.sorted()) + Data([10])
      guard targets.count <= 65536 else {
        status = "设备列表过长，请减少共享设备数量。"
        return
      }
      try child.run()
      control = input
      server = child
      state = .starting
      status = "正在启动服务…"
      DispatchQueue.global().async { [weak self] in
        do {
          try input.fileHandleForWriting.write(contentsOf: targets)
        } catch {
          input.fileHandleForWriting.closeFile()
          return
        }
        let ready = output.fileHandleForReading.readData(ofLength: 6) == Data("ready\n".utf8)
        DispatchQueue.main.async { [weak self] in
          guard let self, self.server === child, self.state == .starting, ready else { return }
          self.state = .serving
          self.status = "运行中 · 已共享 \(self.selection.count) 台设备"
        }
      }
    } catch { status = "无法启动包内 MCP 服务。" }
  }

  func stop(completed: (() -> Void)? = nil) {
    guard server != nil else {
      completed?()
      return
    }
    if let completed { completion = completed }
    guard state != .stopping else { return }
    state = .stopping
    status = "正在释放会话…"
    control?.fileHandleForWriting.closeFile()
  }

  func register() {
    guard !registering, codex || claude else { return }
    let output = Pipe()
    let args = (codex ? ["codex"] : []) + (claude ? ["claude"] : [])
    let child = process("register", args, output)
    child.standardInput = FileHandle.nullDevice
    registering = true
    registration = "正在添加…"
    do {
      try child.run()
      DispatchQueue.global().async { [weak self] in
        let result = output.fileHandleForReading.readDataToEndOfFile()
        child.waitUntilExit()
        DispatchQueue.main.async { [weak self] in
          self?.registering = false
          self?.registration =
            child.terminationStatus == 0
            ? String(decoding: result, as: UTF8.self) : "配置失败，请检查 CLI 安装。"
        }
      }
    } catch {
      registering = false
      registration = "无法启动配置工具。"
    }
  }
}

struct MCPPanel: View {
  @ObservedObject var fleet: Fleet
  @ObservedObject var mcp: MCPController
  @Environment(\.dismiss) var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text("设备 MCP 服务").font(.title2.bold())
        Spacer()
        Button("完成") { dismiss() }.keyboardShortcut(.defaultAction)
      }
      Text("同一用户下的客户端可访问勾选的设备。连接 iOS 模拟器时会按需启动控制服务。停止服务会断开所有客户端。")
        .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      let available = Set(fleet.online.filter { $0.platform != .web && !$0.isCloud }.map(\.id))
      let list = available.union(mcp.selection).sorted()
      ScrollView {
        VStack(alignment: .leading, spacing: 8) {
          if list.isEmpty { Text("没有在线设备").foregroundStyle(.secondary) }
          ForEach(list, id: \.self) { serial in
            Toggle(
              isOn: Binding(
                get: { mcp.selection.contains(serial) },
                set: { value in
                  if value { mcp.selection.insert(serial) } else { mcp.selection.remove(serial) }
                })
            ) {
              if let device = fleet.devices.first(where: { $0.id == serial }) {
                DeviceTitle(device: device).font(.body.monospaced())
              } else {
                Text(serial + " · 离线").font(.body.monospaced())
              }
            }
          }
        }.frame(maxWidth: .infinity, alignment: .leading)
      }.frame(height: 115).disabled(mcp.state != .stopped)
      Toggle("允许独立截图（可能含敏感内容）", isOn: $mcp.allowImage)
        .disabled(mcp.state != .stopped)
      Toggle("允许操作设备（包括手势和系统导航）", isOn: $mcp.allowControl)
        .disabled(mcp.state != .stopped)
        .onChange(of: mcp.allowControl) { _, allowed in
          if !allowed { mcp.allowText = false }
        }
      Toggle("同时允许向已聚焦的编辑框输入文本", isOn: $mcp.allowText)
        .disabled(mcp.state != .stopped || !mcp.allowControl)
      HStack {
        if mcp.state == .stopped {
          Button("启动服务") { mcp.start() }.buttonStyle(.borderedProminent)
            .disabled(mcp.selection.isEmpty || !mcp.selection.isSubset(of: available))
        } else {
          Button("停止服务") { mcp.stop() }.disabled(mcp.state == .stopping)
        }
        Text(mcp.status).foregroundStyle(.secondary)
      }
      Divider()
      Text("添加到 Coding Agent").font(.headline)
      Text("使用所选客户端的 CLI 写入用户级 stdio 配置。关闭服务后配置会保留。")
        .foregroundStyle(.secondary)
      HStack(spacing: 18) {
        Toggle("Codex", isOn: $mcp.codex)
        Toggle("Claude Code", isOn: $mcp.claude)
        Spacer()
        Button("添加配置") { mcp.register() }.disabled(!mcp.codex && !mcp.claude)
      }.disabled(mcp.registering)
      if !mcp.registration.isEmpty { Text(mcp.registration).font(.callout) }
      Button("拷贝其他客户端的 MCP 配置") {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(mcp.config, forType: .string)
      }
    }.padding(24).frame(width: 530)
  }
}

struct MCPButton: View {
  @ObservedObject var fleet: Fleet
  @ObservedObject var mcp: MCPController
  @State private var presented = false
  var body: some View {
    Button {
      presented = true
    } label: {
      Label(mcp.state == .serving ? "MCP · \(mcp.selection.count)" : "MCP", systemImage: "network")
        .foregroundStyle(mcp.state == .serving ? live : Color.primary)
    }.sheet(isPresented: $presented) { MCPPanel(fleet: fleet, mcp: mcp) }
  }
}
