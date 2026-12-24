import SwiftUI

struct IconButtonStyle: ButtonStyle {
  @State private var hovering = false
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .frame(width: 23, height: 24)
      .background(
        Color.white.opacity(configuration.isPressed ? 0.21 : hovering ? 0.12 : 0),
        in: RoundedRectangle(cornerRadius: 5)
      )
      .contentShape(Rectangle())
      .onHover { hovering = $0 }
  }
}

struct RotationButton: View {
  @ObservedObject var model: Monitor

  var body: some View {
    Menu {
      Button("自动旋转") { model.rotate("auto") }
      Divider()
      ForEach([0, 90, 180, 270], id: \.self) { angle in
        Button(angle == 0 ? "0° · 自然方向" : "\(angle)°") { model.rotate(String(angle)) }
      }
    } label: {
      Label(model.rotating ? "旋转中…" : "旋转", systemImage: "rotate.right")
    } primaryAction: {
      model.rotate("next")
    }
    .disabled(model.phase != .live || model.rotating || model.installing)
    .help("将这台设备的屏幕旋转 90°。打开菜单可指定方向或恢复自动旋转。")
  }
}

struct DeviceSettingsButton: View {
  let model: Monitor
  @ObservedObject var fleet: Fleet
  @Binding var presented: Bool

  var body: some View {
    Button {
      fleet.select(model)
      presented = true
    } label: {
      Image(systemName: "gearshape")
        .font(.system(size: 13, weight: .medium))
    }
    .buttonStyle(IconButtonStyle())
    .accessibilityLabel("设置 " + model.device.identifier).help("设置 " + model.device.identifier)
    .popover(isPresented: $presented) {
      Inspector(model: model, close: { presented = false })
        .font(.body).labelStyle(.automatic).buttonStyle(.automatic)
        .padding(18).frame(width: 320)
        .background(Color(red: 0.125, green: 0.126, blue: 0.155).opacity(0.94))
        .tint(accent)
    }
    .onChange(of: fleet.selected?.id) {
      if fleet.selected !== model { presented = false }
    }
  }
}

struct Inspector: View {
  @ObservedObject var model: Monitor
  @State private var confirmingRepair = false
  var close: (() -> Void)? = nil

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack {
        PlatformBadge(platform: model.device.platform)
        Text(verbatim: model.device.identifier).font(.system(.headline, design: .monospaced))
          .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        if let close {
          Spacer()
          Button(action: close) {
            Image(systemName: "xmark.circle.fill").font(.title3).foregroundStyle(.secondary)
          }.buttonStyle(.plain).accessibilityLabel("关闭设备设置").keyboardShortcut(.cancelAction)
        }
      }
      if let status = model.companionStatus {
        Text(status).font(.callout).foregroundStyle(.secondary).fixedSize(
          horizontal: false, vertical: true)
      }
      if model.canRepairRuntime && model.phase == .live {
        Button("更新并重启 Runtime") { confirmingRepair = true }
          .disabled(model.installing || model.rotating)
          .confirmationDialog(
            "会短暂中断该设备所有 ReinKit 会话，并保留云设备占用。", isPresented: $confirmingRepair,
            titleVisibility: .visible
          ) {
            Button("更新并重启") { model.send("cloudRepair") }
            Button("取消", role: .cancel) {}
          }
      }
      if model.isWeb {
        WebPanel(model: model).id(model.screen.stream)
      } else if model.touchSupported {
        HStack {
          Label(
            model.screen.keyboardAllowed ? "点击输入框后可用 Mac 键盘" : "点击画面直接操作", systemImage: "keyboard"
          )
          .font(.callout).foregroundStyle(.secondary)
          Spacer()
          if model.device.platform == .android {
            RotationButton(model: model).fixedSize()
          }
        }
        if model.device.platform == .android && model.screen.keyboardAllowed {
          Text("首次输入中文时切换到 ReinKit 输入法。停止投屏后保留，可在设备上自行切换。")
            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        if model.isIOS {
          Text("松开鼠标后执行点击、长按或拖动。滚轮可滑动页面。").font(.callout).foregroundStyle(.secondary).fixedSize(
            horizontal: false, vertical: true)
        }
      } else if model.phase == .live {
        Label("当前会话仅可观看", systemImage: "eye").foregroundStyle(.secondary)
      }
      if let error = model.rotationError {
        Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
          .fixedSize(horizontal: false, vertical: true)
      }
      Text("\(model.resolution)   ·   \(model.fps) fps   ·   \(model.bitrate) Mbps").font(
        .caption.monospacedDigit()
      ).foregroundStyle(.secondary)
      if !model.isWeb {
        Divider()
        videoPanel
        if model.isHarmony {
          Text("画面静止时帧率会降低。点击和滑动在抬起时发送。")
            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        } else if !model.isIOS {
          Divider()
          audioPanel
          Divider()
          microphonePanel
        }
      }
      if let warning = model.inputError ?? model.warning {
        Label(warning, systemImage: "exclamationmark.triangle").foregroundStyle(.orange).fixedSize(
          horizontal: false, vertical: true)
      }
    }
  }
  private func heading(_ name: String, _ icon: String) -> some View {
    HStack(spacing: 8) {
      Image(systemName: icon).foregroundStyle(accent).frame(width: 17)
      Text(name).font(.headline)
    }
  }

  private var videoPanel: some View {
    VStack(alignment: .leading, spacing: 13) {
      heading(model.isHarmony ? "视频 · H.264" : "视频", "video")
      Picker(
        "画质", selection: Binding(get: { model.quality }, set: { model.configure($0, model.codec) })
      ) {
        ForEach(Quality.allCases, id: \.self) { Text($0.title).tag($0) }
      }.labelsHidden().pickerStyle(.segmented)
      Text(model.isIOS ? "原生尺寸 · 按档位调整帧率和码率" : model.quality.target(harmony: model.isHarmony)).font(
        .callout
      ).foregroundStyle(
        .secondary)
      if !model.isHarmony {
        HStack {
          Text("编码")
          Spacer()
          Picker(
            "编码",
            selection: Binding(get: { model.codec }, set: { model.configure(model.quality, $0) })
          ) {
            Text("H.264").tag("avc1")
            Text("HEVC").tag("hvc1")
          }.labelsHidden().frame(width: 118)
        }
      }
    }.disabled(model.busy || model.rotating || model.installing)
  }

  private var audioPanel: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        heading("应用声音 → Mac", "waveform")
        Spacer()
        Toggle("应用声音 → Mac", isOn: Binding(get: { model.listening }, set: model.listen))
          .labelsHidden().toggleStyle(.switch)
          .disabled((!model.listening && model.phase != .live) || model.mutedPending)
      }
      TextField("全部应用（可填包名或 UID）", text: $model.target)
        .textFieldStyle(.plain).font(.callout)
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background(.white.opacity(0.065), in: RoundedRectangle(cornerRadius: 8))
        .disabled(model.listening)
      if model.speaker != nil {
        ProgressView(value: model.level).progressViewStyle(.linear).tint(live)
      }
      Text(model.audioStatus.isEmpty ? "留空接收所有允许采集的应用声音，开启后在设备上确认。" : model.audioStatus)
        .font(.callout).foregroundStyle(
          !model.listening && !model.audioStatus.isEmpty ? Color.orange : Color.secondary
        )
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private var microphoneHint: String {
    if let message = model.micMessage { return message }
    if model.micPending { return model.micEnabled ? "正在关闭…" : "正在开启…" }
    if model.micEnabled { return "已开启。请允许模拟器使用 Mac 麦克风，并在目标应用中授权录音。" }
    if model.phase == .live && !model.micSupported { return "此设备不支持 Mac 麦克风输入。" }
    return "供本机模拟器内有录音权限的应用使用。"
  }

  private var microphonePanel: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        heading("Mac 麦克风 → 模拟器", model.micEnabled ? "mic.fill" : "mic")
        Spacer()
        Toggle("Mac 麦克风 → 模拟器", isOn: Binding(get: { model.micEnabled }, set: model.setHostMic))
          .labelsHidden().toggleStyle(.switch)
          .disabled(
            !model.micSupported || model.micPending || (!model.micEnabled && model.phase != .live))
      }
      Text(microphoneHint)
        .font(.callout)
        .foregroundStyle(
          model.micMessage != nil ? Color.orange : model.micEnabled ? live : Color.secondary
        )
        .fixedSize(horizontal: false, vertical: true)
    }
  }
}

struct WebActions: View {
  @ObservedObject var model: Monitor

  var body: some View {
    HStack(spacing: 8) {
      Menu {
        ForEach(model.tabs, id: \.self) { tab in
          Button {
            model.fleet?.select(model)
            model.selectTab(tab)
          } label: {
            if model.activeTab == tab {
              Label(tab, systemImage: "checkmark")
            } else {
              Text(tab)
            }
          }
        }
      } label: {
        Text(model.activeTab.isEmpty ? "标签页" : model.activeTab)
      }
      .fixedSize().disabled(model.tabs.count < 2).help("切换观看的标签页，不改变浏览器焦点")
      switch model.access {
      case "held":
        Button("交还") { model.takeover(false) }.buttonStyle(.borderedProminent).tint(.orange)
          .help("交还给调用方，后续操作需要重新观察")
      case "available":
        Button("接管") {
          model.fleet?.select(model)
          model.takeover(true)
        }.buttonStyle(.bordered).disabled(model.phase != .live)
          .help("暂停该会话的 Agent 操作，允许人工输入")
      case "busy":
        Text("他人接管").foregroundStyle(.orange)
      default:
        Text("只读").foregroundStyle(.secondary)
      }
    }.labelStyle(.titleAndIcon).fixedSize()
  }
}

private struct WebPanel: View {
  @ObservedObject var model: Monitor
  @State private var draft = ""
  var body: some View {
    WebActions(model: model)
    if model.access == "held" {
      Label("已接管 · Agent 暂停读写", systemImage: "hand.raised.fill").foregroundStyle(.orange)
      Text("可点击、滚动和导航。切换设备或停止投屏会交还控制权。")
        .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      if model.webText {
        Text("点击网页输入框后可直接用 Mac 键盘输入。").font(.callout).foregroundStyle(.secondary)
        HStack {
          TextField("发送到已聚焦的输入框", text: $draft).onSubmit { commit() }
          Button("发送") { commit() }.disabled(draft.isEmpty || draft.utf8.count > 4096)
        }
        HStack {
          ForEach(["Tab", "Enter", "Backspace", "Escape"], id: \.self) { key in
            Button(key) { model.webInput(key, key: true) }
          }
        }.controlSize(.small)
      }
    } else {
      Text(model.access == "available" ? "当前只读。接管后可点击和滚动页面，调用方的操作将暂停。" : "观看和切换标签页不会改变调用方的控制权。")
        .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
  }
  private func commit() {
    guard !draft.isEmpty, draft.utf8.count <= 4096 else { return }
    model.webInput(draft)
    draft = ""
  }
}
