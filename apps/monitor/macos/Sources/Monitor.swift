import SwiftUI

enum Quality: String, CaseIterable {
  case low, medium, high, ultra
  var title: String {
    switch self {
    case .low: "流畅"
    case .medium: "标准"
    case .high: "高清"
    case .ultra: "超清"
    }
  }
  func target(harmony: Bool) -> String {
    let size: String
    let rate: String
    switch self {
    case .low:
      size = harmony ? "1/3 原图" : "854 px"
      rate = "15 fps  ·  1 Mbps"
    case .medium:
      size = harmony ? "1/2 原图" : "1280 px"
      rate = "30 fps  ·  4 Mbps"
    case .high:
      size = harmony ? "原分辨率" : "1920 px"
      rate = "30 fps  ·  8 Mbps"
    case .ultra:
      size = harmony ? "原分辨率" : "2560 px"
      rate = "60 fps  ·  16 Mbps"
    }
    return (harmony ? "目标  " : "目标长边  ") + size + "  ·  " + rate
  }
}

struct TreeNode: Identifiable {
  let node: RemoteNode
  let depth: Int
  let area: CGRect
  var id: String { node.ref }
  var role: String { node.role }
  var name: String { node.name }
  var ref: String? { node.enabled && node.clickable ? node.ref : nil }

  static func rows(_ event: Event) -> [TreeNode] {
    guard let width = event.width, let height = event.height else { return [] }
    var depths = [String: Int]()
    return (event.nodes ?? []).compactMap { node in
      guard depths[node.ref] == nil, let area = node.area(width: width, height: height) else {
        return nil
      }
      let depth = node.parent.flatMap { depths[$0] }.map { $0 + 1 } ?? 0
      depths[node.ref] = depth
      return TreeNode(node: node, depth: depth, area: area)
    }
  }
}

@MainActor
final class Monitor: ObservableObject, Identifiable {
  enum Phase { case idle, connecting, waiting, live }
  let id: Int
  let device: Device
  var selected: String { device.id }
  var isWeb: Bool { device.platform == .web }
  @Published private(set) var tabs = [String]()
  @Published private(set) var activeTab = ""
  @Published private(set) var access = "watch"
  @Published private(set) var address = ""
  @Published private(set) var webText = false
  var isIOS: Bool { device.platform == .ios }
  @Published private(set) var tree = [TreeNode]()
  @Published private var treeRequest: String?
  var treePending: Bool { treeRequest != nil }
  @Published private(set) var treeError: String?
  @Published private(set) var treeObservation: String?
  @Published var highlighted = false { didSet { updateHighlight() } }
  @Published var selectedNode: TreeNode? { didSet { updateHighlight() } }
  private func updateHighlight() { screen.highlight = highlighted ? selectedNode?.area : nil }
  private var treeExpires = ContinuousClock.now
  var isHarmony: Bool { device.platform == .harmony }
  weak var fleet: Fleet?
  var visible = true {
    didSet {
      if !visible {
        screen.releaseKeyboard()
        screen.clearTree()
        clearSnapshot()
      } else if !oldValue {
        nextTree = .distantPast
      }
      screen.group.setAccessibilityElement(visible)
    }
  }
  @Published private(set) var phase = Phase.idle { didSet { fleet?.phaseChanged(self) } }
  @Published private(set) var quality = Quality.medium
  @Published private(set) var codec = "avc1"
  @Published private(set) var warning: String?
  @Published private(set) var companionStatus: String?
  @Published private(set) var canRepairRuntime = false
  @Published private(set) var rotating = false
  @Published var rotationError: String?
  @Published private(set) var touchSupported = false
  @Published private(set) var keys = [String]()
  @Published private(set) var installing = false
  @Published var installMessage: String?
  @Published private(set) var installFailed = false
  @Published var touchEnabled = true {
    didSet {
      fleet?.setBroadcast(false)
      updateInteraction()
      if oldValue != touchEnabled {
        treeRequest = nil
        treeObservation = nil
        if touchEnabled && fleet?.showsTree == true { readTree() }
      }
    }
  }
  private var mobileText = false
  private func updateInteraction() {
    screen.interactive =
      touchSupported && touchEnabled && phase == .live && !rotating && !installing
    screen.keyboardAllowed =
      screen.interactive && (isWeb ? webText && access == "held" : mobileText)
  }
  @Published var inputError: String?
  @Published var showInputMethodNotice = false
  #if SMOKE
    private(set) var completedInputs = 0
    private(set) var lastReceipt = 0.0
  #endif
  @Published private(set) var audioStatus = ""
  @Published private(set) var listening = false
  @Published private(set) var mutedPending = false
  @Published private(set) var micSupported = false
  @Published private(set) var micEnabled = false
  @Published private(set) var micPending = false
  @Published private(set) var micMessage: String?
  @Published var target = ""
  @Published private(set) var resolution = "—"
  @Published private(set) var fps = "—"
  @Published private(set) var bitrate = "—"
  @Published private(set) var level: Float = 0

  let screen = Screen()
  private(set) var speaker: Speaker?
  private var nextTree = Date.distantPast
  private var followUpTree = false
  private var started = Date()
  private var lastTick = Date()
  private var bytes = 0
  private(set) var frames = 0
  private var sourceLabel = ""
  var connected: Bool { phase != .idle }
  var busy: Bool { phase == .connecting || phase == .waiting }

  init(id: Int, device: Device, fleet: Fleet, quality: Quality) {
    self.id = id
    self.device = device
    self.fleet = fleet
    self.quality = quality
    screen.setAccessibilityElement(false)
    screen.group.surface = screen
    screen.group.setAccessibilityElement(true)
    screen.group.setAccessibilityRole(.group)
    screen.group.deviceLabel = isHarmony ? "HarmonyOS · \(id)" : device.label
    screen.group.showsTreeStatus = !isWeb
    screen.group.status = .loading
    screen.group.setAccessibilityIdentifier(
      isHarmony ? "reinkit.harmony.\(id)" : "reinkit." + selected)
    screen.onSelect = { [weak self] in
      guard let self, self.visible else { return }
      self.fleet?.select(self)
    }
    screen.onPointer = { [weak self] event in
      guard let self else { return }
      self.fleet?.route(self, event)
    }
    screen.onKeyboard = { [weak self] value, key in
      guard let self, self.visible, self.fleet?.selected === self,
        self.screen.interactive, self.screen.keyboardAllowed, let stream = self.screen.stream
      else { return }
      if self.isWeb {
        self.webInput(value, key: key)
      } else {
        self.clearSnapshot()
        self.send("keyboard", ["stream": stream, (key ? "key" : "text"): value])
      }
    }
    screen.onKeyboardBlur = { [weak self] in
      guard let self, let stream = self.screen.stream else { return }
      self.send("keyboardBlur", ["stream": stream])
    }
    screen.onPress = { [weak self] ref, observation, stream in
      guard let self, self.visible, self.screen.interactive, self.screen.stream == stream else {
        return false
      }
      self.clearSnapshot()
      self.send("press", ["ref": ref, "observationId": observation, "stream": stream])
      return true
    }
  }

  func send(_ type: String, _ options: [String: Any] = [:]) {
    var command = options
    command["id"] = id
    command["serial"] = selected
    command["type"] = type
    fleet?.send(command)
  }

  func pointer(_ event: [String: Any]) {
    guard touchSupported else { return }
    if let phase = event["phase"] as? String, phase == "down" || phase == "wheel" {
      if inputError != nil { inputError = nil }
      clearSnapshot()
      screen.clearTree()
    }
    send("pointer", event)
  }

  func selectTab(_ tab: String) {
    guard isWeb, tabs.contains(tab), tab != activeTab, let stream = screen.stream else { return }
    screen.cancelContact()
    send("webTab", ["surfaceId": tab, "stream": stream])
  }

  private var takeOnSelection = false

  func didSelect() {
    guard isWeb, fleet?.ownedWeb.contains(selected) == true else { return }
    takeOnSelection = true
    takeIfReady()
  }

  private func takeIfReady() {
    guard takeOnSelection, phase == .live, fleet?.selected === self, access == "available" else {
      return
    }
    takeover(true)
  }

  func takeover(_ enabled: Bool) {
    guard isWeb, let stream = screen.stream,
      enabled ? (access == "available" && phase == .live) : access == "held"
    else { return }
    screen.cancelContact()
    takeOnSelection = false
    send("webControl", ["enabled": enabled, "stream": stream])
  }

  func webNavigate(_ operation: String, url: String? = nil) {
    guard isWeb, access == "held", visible, fleet?.selected === self, screen.interactive,
      let stream = screen.stream
    else { return }
    screen.cancelContact()
    var command = ["stream": stream, "operation": operation]
    if let url { command["url"] = url }
    send("webNavigate", command)
  }

  func webInput(_ value: String, key: Bool = false) {
    guard isWeb, webText, visible, fleet?.selected === self, screen.interactive,
      let stream = screen.stream, !value.isEmpty
    else { return }
    send(key ? "webKey" : "webText", ["stream": stream, (key ? "key" : "text"): value])
  }

  func connect() {
    phase = .connecting
    send(
      "select", ["platform": device.platform.rawValue, "quality": quality.rawValue, "codec": codec])
  }

  func reconnectCloud() {
    guard device.isCloud else { return }
    reset()
    phase = .connecting
    warning = "正在刷新连接地址…"
    send("cloudReconnect")
  }

  func deselect() {
    takeOnSelection = false
    screen.releaseKeyboard()
    if isWeb && access == "held" { takeover(false) }
    clearSnapshot()
    if listening { listen(false) }
    if micEnabled || micPending { send("hostMic", ["enabled": false]) }
  }

  func navigate(_ key: String) {
    guard keys.contains(key), visible, screen.interactive,
      let stream = screen.stream
    else { return }
    screen.cancelContact()
    clearSnapshot()
    screen.clearTree(.submitted)
    inputError = nil
    send("navigate", ["stream": stream, "key": key])
  }

  func install(_ url: URL, stream: String, package: String, replace: Bool, testOnly: Bool) {
    guard phase == .live, !rotating, !installing, screen.stream == stream, fleet?.selected === self
    else { return }
    fleet?.setBroadcast(false)
    installing = true
    updateInteraction()
    clearSnapshot()
    screen.clearTree()
    installMessage = nil
    send(
      "install",
      [
        "path": url.path, "stream": stream, "package": package, "replace": replace,
        "testOnly": testOnly,
      ])
  }

  func rotate(_ target: String) {
    guard device.platform == .android, phase == .live, !rotating, !installing,
      let stream = screen.stream
    else {
      return
    }
    fleet?.setBroadcast(false)
    rotationError = nil
    rotating = true
    clearSnapshot()
    screen.interactive = false
    screen.clearTree()
    send("rotate", ["stream": stream, "target": target])
  }

  func configure(_ next: Quality, _ encoding: String) {
    guard !busy, !rotating, !installing, next != quality || encoding != codec else { return }
    quality = next
    codec = encoding
    warning = nil
    if connected {
      clearSnapshot()
      screen.clearTree()
      screen.interactive = false
      phase = .connecting
      send("configure", ["quality": quality.rawValue, "codec": codec])
    }
  }

  func readTree() {
    guard !isWeb, phase == .live, visible, !rotating, !installing, fleet?.selected === self,
      !treePending,
      let stream = screen.stream
    else { return }
    clearSnapshot()
    let request = UUID().uuidString
    treeRequest = request
    treeError = nil
    send("snapshot", ["stream": stream, "treeRequest": request])
  }

  func pressNode(_ ref: String) {
    guard visible, fleet?.selected === self, phase == .live, screen.interactive,
      !treePending,
      let stream = screen.stream, let observation = treeObservation,
      tree.contains(where: { $0.ref == ref })
    else { return }
    guard ContinuousClock.now < treeExpires else {
      expireTree()
      return
    }
    clearSnapshot()
    screen.clearTree(.submitted)
    inputError = nil
    send("press", ["ref": ref, "observationId": observation, "stream": stream])
  }

  private func expireTree() {
    treeObservation = nil
    treeError = "快照已过期，刷新后可点按控件。"
  }

  func listen(_ enabled: Bool) {
    guard device.platform == .android, connected, !mutedPending else { return }
    listening = enabled
    audioStatus = ""
    if enabled {
      audioStatus = "正在请求授权…"
      send("listen", ["target": String(target.prefix(256))])
    } else {
      stopSpeaker()
      mutedPending = true
      send("mute")
    }
  }

  func setHostMic(_ enabled: Bool) {
    guard micSupported, !micPending, micEnabled != enabled, phase == .live || !enabled else {
      return
    }
    micPending = true
    micMessage = nil
    send("hostMic", ["enabled": enabled])
  }

  private func stopSpeaker() {
    speaker?.stop()
    speaker = nil
    listening = false
    level = 0
    audioStatus = ""
  }

  func disconnect(_ reason: String? = nil) {
    if connected { send("stop") }
    reset()
    warning = reason
  }

  func clearSnapshot() {
    guard treePending || !tree.isEmpty || treeError != nil || selectedNode != nil else { return }
    selectedNode = nil
    treeObservation = nil
    tree = []
    treeRequest = nil
    treeError = nil
  }

  private func reset() {
    companionStatus = nil
    canRepairRuntime = false
    if isWeb {
      tabs = []
      activeTab = ""
      address = ""
      access = "watch"
      touchSupported = false
      webText = false
    }
    clearSnapshot()
    installing = false
    installMessage = nil
    screen.interactive = false
    rotating = false
    rotationError = nil
    inputError = nil
    showInputMethodNotice = false
    nextTree = .distantPast
    stopSpeaker()
    mutedPending = false
    micSupported = false
    micEnabled = false
    micPending = false
    micMessage = nil
    phase = .idle
    resolution = "—"
    screen.reset()
    resetMetrics()
  }

  private func resetMetrics() {
    fps = "—"
    bitrate = "—"
    frames = 0
    bytes = 0
    started = Date()
    lastTick = started
  }

  func receive(_ event: Event, _ data: Data) {
    guard event.id == id && connected else { return }
    switch event.type {
    // A tile can be selected again on the same stream while its old read is in flight.
    case "snapshot"
    where visible && event.stream == screen.stream && phase == .live && treePending
      && event.treeRequest == treeRequest:
      treeRequest = nil
      screen.updateTree(event, unconfirmed: inputError != nil)
      tree = TreeNode.rows(event)
      treeError = event.message
      treeExpires = ContinuousClock.now + .seconds(5)
      treeObservation =
        screen.interactive && tree.contains(where: { $0.ref != nil }) ? event.observationId : nil
    case "installation" where event.stream == screen.stream && installing:
      installing = false
      installFailed = event.message != nil
      installMessage = event.message ?? "应用已安装"
      updateInteraction()
      nextTree = .distantPast
      fleet?.objectWillChange.send()
    case "web" where isWeb:
      tabs = event.surfaces ?? []
      activeTab = event.surfaceId ?? ""
      address = event.address ?? ""
      access = event.access ?? "watch"
      webText = event.text == true
      if event.width == 0 {
        screen.reset()
        screen.stream = event.stream
        touchSupported = false
        phase = .connecting
        warning = tabs.isEmpty ? "等待可共享的标签页" : nil
      }
      if event.width != 0 && screen.stream == event.stream {
        touchSupported = access == "held"
        updateInteraction()
      }
      if access == "held" && fleet?.selected !== self { takeover(false) }
      takeIfReady()
    case "format":
      guard let width = event.width, let height = event.height, let stream = event.stream,
        let preset = Quality(rawValue: event.quality ?? ""), let codec = event.codec
      else {
        disconnect("收到无效的视频格式。")
        return
      }
      screen.reset()
      nextTree = .distantPast
      followUpTree = false
      clearSnapshot()
      if installing {
        installing = false
        installFailed = true
        installMessage = "画面已切换，请检查安装结果。"
      }
      rotating = false
      mobileText = event.text == true
      touchSupported = event.touch == true
      keys = event.keys ?? []
      screen.videoSize = CGSize(width: width, height: height)
      screen.stream = stream
      inputError = nil
      resolution = "\(width) × \(height)"
      self.codec = codec
      quality = preset
      warning = event.message
      phase = .waiting
      resetMetrics()
    case "rotation" where event.stream == screen.stream && rotating:
      rotating = false
      rotationError = event.message
      updateInteraction()
      nextTree = .distantPast
      // Auto mode and fixed-orientation apps can keep the same stream and phase.
      fleet?.objectWillChange.send()
    case "tree"
    where !isWeb && event.stream == screen.stream && phase == .live && visible && !rotating
      && !installing:
      screen.updateTree(event, unconfirmed: inputError != nil)
      if let row = selectedNode,
        !screen.tree.contains(where: {
          $0.role == row.role && $0.name == row.name && $0.bounds == row.node.bounds
        })
      {
        selectedNode = nil
        treeError = "选中节点已变化，请刷新快照。"
      }
    case "frame" where event.stream == screen.stream:
      guard phase == .waiting || phase == .live else { return }
      do {
        try screen.enqueue(event, bytes: data, hevc: codec == "hvc1")
        frames += 1
        bytes += data.count
      } catch { disconnect("视频解码失败。请切换编码或降低画质。") }
    case "imeSwitch" where event.stream == screen.stream:
      showInputMethodNotice = true
    case "inputError" where event.stream == screen.stream:
      showInputMethodNotice = false
      clearSnapshot()
      screen.cancelContact()
      screen.clearTree(.unconfirmed)
      nextTree = .distantPast
      inputError = event.message
    case "inputDone" where event.stream == screen.stream:
      clearSnapshot()
      screen.clearTree()
      if fleet?.broadcast != true {
        // A dispatched input can precede the first frame of the destination activity.
        nextTree = Date().addingTimeInterval(0.12)
        followUpTree = !isHarmony
      }
      if inputError != nil { inputError = nil }
      #if SMOKE
        completedInputs += 1
        lastReceipt = ProcessInfo.processInfo.systemUptime
      #endif
    case "hostMicAvailable":
      micSupported = true
    case "hostMic":
      micPending = false
      micEnabled = event.enabled == true
      micMessage = event.message
    case "consent" where listening:
      sourceLabel = event.label ?? ""
      audioStatus = "请在 Android 设备上确认授权 · \(sourceLabel)"
    case "audioReady" where listening:
      audioStatus = "已授权，等待应用声音 · \(sourceLabel)"
    case "pcm" where listening:
      do {
        if speaker == nil {
          speaker = Speaker()
          audioStatus = "\(sourceLabel)  ·  PCM 48 kHz"
        }
        try speaker?.enqueue(data)
      } catch {
        listen(false)
        audioStatus = "声音输出失败，请检查 Mac 输出设备。"
      }
    case "audioError" where listening:
      stopSpeaker()
      audioStatus = event.message ?? "音轨已结束。"
    case "muted":
      mutedPending = false
    case "cloudTreeReady" where device.isCloud:
      if fleet?.showsTree == true { readTree() }
    case "cloudCompanion" where device.isCloud:
      companionStatus = event.message
      canRepairRuntime = event.retryable == true
    case "cloudStage" where device.isCloud && phase == .connecting:
      warning = event.message
    case "cloudRetry" where device.isCloud:
      reset()
      phase = .connecting
      warning = event.message
      fleet?.setBroadcast(false)
    case "error":
      reset()
      warning = event.message
    default: break
    }
  }

  func tick() {
    guard connected else { return }
    if treeObservation != nil, ContinuousClock.now >= treeExpires { expireTree() }
    let renderer = screen.display.sampleBufferRenderer
    if renderer.status == .failed {
      disconnect("解码器无法显示画面，请切换配置。")
      return
    }
    if phase == .waiting {
      if screen.display.isReadyForDisplay {
        phase = .live
        updateInteraction()
        takeIfReady()
      } else if Date().timeIntervalSince(started) > 12 {
        if device.isCloud {
          reconnectCloud()
          return
        }
        disconnect("等待画面超时，请检查设备或降低画质。")
      }
    }
    if screen.observation != nil, !screen.group.wantsTree, ContinuousClock.now >= treeExpires {
      screen.clearTree(inputError == nil ? .loading : .unconfirmed)
    }
    // A second observe can revoke the one-shot ref on iOS and HarmonyOS.
    // Keep the same AX snapshot during the short manual activation window.
    if !isWeb && phase == .live && visible && screen.group.wantsTree && !rotating && !installing
      && !treePending
      && treeObservation == nil, let stream = screen.stream,
      Date() >= nextTree
    {
      // A remote UITest layout dump shares HDC bandwidth with video and input.
      let interval = isHarmony ? 2.0 : (fleet?.detail == true ? 0.65 : 1.25)
      nextTree = Date().addingTimeInterval(followUpTree ? 0.25 : interval)
      followUpTree = false
      send("tree", ["stream": stream])
    }
    if let speaker { level = speaker.peak }
    let elapsed = Date().timeIntervalSince(lastTick)
    if phase == .live, elapsed >= 1 {
      fps = String(format: "%.1f", Double(frames) / elapsed)
      bitrate = String(format: "%.2f", Double(bytes) * 8 / elapsed / 1_000_000)
      bytes = 0
      frames = 0
      lastTick = Date()
    }
  }
}
