import SwiftUI

@MainActor
final class Fleet: ObservableObject {
  @Published private(set) var devices: [Device] = []
  @Published private(set) var refreshing = false
  @Published private(set) var running = false
  @Published private var discoveryMessage: String?
  @Published private var settingsWarning: String?
  var discoveryError: String? { discoveryMessage ?? settingsWarning }
  @Published private(set) var micWarning: String?
  @Published private(set) var tiles: [Monitor] = []
  @Published private(set) var selected: Monitor?
  @Published private(set) var detail = false
  @Published private(set) var actualWebSize = false

  func toggleWebSize() {
    guard detail, selected?.isWeb == true else { return }
    cancelContacts()
    actualWebSize.toggle()
  }

  @Published var showsTree = false {
    didSet {
      cancelContacts()
      if showsTree {
        selected?.readTree()
      } else {
        selected?.clearSnapshot()
      }
    }
  }
  @Published var showsSwitcher = false {
    didSet { if showsSwitcher { cancelContacts() } }
  }
  @Published private(set) var broadcast = false
  @Published private(set) var liveCount = 0
  @Published var freeLayout = false {
    didSet {
      cancelContacts()
      if freeLayout { placement.sync(wallSpace) }
    }
  }
  @Published private(set) var placement = FreeLayout()
  private var wallSpace = WallSpace()

  func updateWall(_ space: WallSpace) {
    guard space != wallSpace else { return }
    cancelContacts()
    wallSpace = space
    if freeLayout { placement.sync(space) }
  }

  func arrange(_ style: WallSpace.Arrangement) {
    guard freeLayout, !detail else { return }
    cancelContacts()
    placement.arrange(in: wallSpace, style)
  }

  func drag(_ tile: Monitor, from start: CGRect, by delta: CGSize, resize: Bool) {
    guard freeLayout, !detail, tiles.contains(where: { $0 === tile }) else { return }
    placement.drag(tile.selected, from: start, by: delta, resize: resize)
  }

  let mcp = MCPController()
  let cloud = CloudCatalog()
  let plugins = PluginCatalog()
  @Published var showsSettings = false {
    didSet { if showsSettings { cancelContacts() } }
  }
  @Published private(set) var cloudAvailable = false
  @Published var cloudWarning: String?
  @Published private(set) var creatingWeb = false
  @Published private(set) var ownedWeb = Set<String>()
  @Published private(set) var webError: String?
  private let bridge = Bridge()

  func clearWebError() {
    if webError != nil { webError = nil }
  }
  func createWeb(_ configuration: WebConfiguration) {
    guard running, !creatingWeb, let command = configuration.command else { return }
    webError = nil
    creatingWeb = true
    send(command)
  }
  func closeWeb(_ serial: String) {
    guard ownedWeb.contains(serial) else { return }
    send(["type": "webClose", "serial": serial])
  }
  private var timer: Timer?
  private let settings = MonitorSettings()
  @Published private(set) var sources: [String] = []
  @Published private(set) var failedSources: [String] = []
  @Published private(set) var localAdbStopped = false
  @Published private(set) var startingAdb = false
  @Published private(set) var adbMissing = false
  @Published private(set) var adbError: String?
  private var nextID = 0
  private var contacts: [Int: [(Monitor, String)]] = [:]
  var onExit: (() -> Void)?
  var online: [Device] { devices.filter(\.available) }
  var canBroadcast: Bool {
    !detail && tiles.count > 1
      && tiles.allSatisfy {
        !$0.isIOS && !$0.isWeb && $0.phase == .live && $0.touchSupported && $0.touchEnabled
          && !$0.rotating
          && !$0.installing
      }
  }

  func start() {
    #if !SMOKE
      do {
        sources = try settings.load()
      } catch {
        settingsWarning = "无法读取设备源，请检查 ~/.reinkit/config/adb-sources.json 和目录权限。"
      }
    #endif
    do {
      try bridge.start(
        receive: { [weak self] event, data in self?.receive(event, data) },
        closed: { [weak self] in self?.closed() })
      running = true
      timer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
        MainActor.assumeIsolated {
          guard let self else { return }
          for tile in self.tiles { tile.tick() }
        }
      }
      refresh()
    } catch { closed() }
  }

  func shutdown() {
    timer?.invalidate()
    mcp.stop()
    stopAll()
    bridge.close()
    if !running { closed() }
  }

  private func closed() {
    timer?.invalidate()
    if tiles.contains(where: { $0.micEnabled || $0.micPending }) {
      micWarning = "连接中断，请在模拟器的 Microphone 面板检查麦克风是否已关闭。"
    }
    if creatingWeb { webError = "服务已退出，请重新打开 Monitor。" }
    creatingWeb = false
    cloudAvailable = false
    cloud.reset()
    plugins.closed()
    ownedWeb.removeAll()
    running = false
    refreshing = false
    startingAdb = false
    stopAll()
    discoveryMessage = "SDK 服务已退出，请重新打开应用。"
    if let exit = onExit {
      onExit = nil
      mcp.stop(completed: exit)
    } else {
      mcp.stop()
    }
  }

  func send(_ command: [String: Any]) {
    guard running else { return }
    do { try bridge.send(command) } catch {
      bridge.close()
      closed()
    }
  }

  func startLocalAdb() {
    guard running, localAdbStopped, !startingAdb else { return }
    startingAdb = true
    adbError = nil
    adbMissing = false
    send(["type": "startLocalAdb"])
  }

  func refresh() {
    guard running else { return }
    refreshing = true
    if CommandLine.arguments.contains("--web-only") {
      send(["type": "list", "webOnly": true])
      return
    }
    send(["type": "list", "sources": sources, "refresh": true])
  }

  func setSources(_ next: [String]) {
    guard running else { return }
    let removed = Set(sources).subtracting(next)
    func removedTarget(_ target: String) -> Bool {
      removed.contains(where: { target == $0 || target.hasPrefix($0 + "/") })
    }
    for tile in tiles where removedTarget(tile.selected) { remove(tile) }
    let unshared = mcp.selection.filter(removedTarget)
    if !unshared.isEmpty {
      mcp.stop()
      mcp.selection.subtract(unshared)
    }
    #if !SMOKE
      if MonitorSettings.android(next) != MonitorSettings.android(sources) {
        do {
          try settings.save(next)
          settingsWarning = nil
        } catch {
          settingsWarning = "设备源仅在本次运行中生效，请检查 ~/.reinkit/config/adb-sources.json 和目录权限。"
        }
      }
    #endif
    sources = next
    send(["type": "list", "sources": next])
  }

  private func receive(_ event: Event, _ data: Data) {
    if event.type == "localAdb" {
      startingAdb = false
      adbMissing = event.adbMissing ?? false
      adbError = event.message
      if event.message == nil { refresh() }
    } else if event.type == "devices" {
      refreshing = event.pending ?? false
      failedSources = event.failed ?? []
      localAdbStopped = event.localAdbStopped ?? false
      if !localAdbStopped {
        adbMissing = false
        adbError = nil
      }
      if discoveryMessage != event.message { discoveryMessage = event.message }
      if let devices = event.devices {
        let unavailable = event.unavailable ?? []
        let updated = devices + self.devices.filter { unavailable.contains($0.platform) }
        guard self.devices != updated else { return }
        self.devices = updated
        for tile in tiles
        where tile.connected && !online.contains(where: { $0.id == tile.selected }) {
          tile.disconnect("设备已离线，请检查连接。")
        }
      }
    } else if event.type == "plugins" {
      plugins.receive(event)
    } else if event.type == "cloudAvailable" {
      cloudAvailable = event.available ?? true
      cloud.reset()
    } else if event.type == "cloudWarning" || event.type == "cloudLost" {
      cloudWarning = event.message
      if event.type == "cloudLost", let tile = tiles.first(where: { $0.selected == event.serial }) {
        if selected === tile { clearSelection() }
        tile.disconnect()
        tiles.removeAll { $0 === tile }
        if tiles.isEmpty { resetLayout() }
      }
    } else if event.type == "cloudAdded" {
      if let serial = event.serial, running { add(serial) }
      cloud.added(event.message)
    } else if event.request != nil {
      cloud.receive(event, fleet: self)
    } else if event.type == "webCreated" {
      webError = event.message
      if let serial = event.serial, event.message == nil {
        ownedWeb.insert(serial)
        add(serial)
      }
      creatingWeb = false
    } else if event.type == "webClosed", let serial = event.serial {
      webError = event.message
      if event.message == nil {
        ownedWeb.remove(serial)
        if let tile = tiles.first(where: { $0.selected == serial }) { remove(tile) }
      }
    } else if let id = event.id {
      tiles.first { $0.id == id }?.receive(event, data)
    }
  }

  func add(_ serial: String, quality: Quality = .medium, focus: Bool = true) {
    guard running, let device = online.first(where: { $0.id == serial }) else { return }
    let keepDetail = detail && focus
    if let old = tiles.first(where: { $0.selected == serial }) {
      if old.device.isCloud && !old.connected { old.reconnectCloud() }
      if old.connected {
        if focus { select(old) }
        return
      }
      remove(old)
    }
    showGrid()
    nextID += 1
    let tile = Monitor(id: nextID, device: device, fleet: self, quality: quality)
    tiles.append(tile)
    if focus { select(tile, enlarge: keepDetail) }
    tile.connect()
  }

  func addAll() {
    for device in online { add(device.id, focus: false) }
    showGrid()
  }

  func moveToFront(_ tile: Monitor) {
    guard let first = tiles.first else { return }
    swap(tile, with: first)
  }

  func swap(_ tile: Monitor, with peer: Monitor) {
    guard !detail, !freeLayout, tile !== peer, let index = tiles.firstIndex(where: { $0 === tile }),
      let other = tiles.firstIndex(where: { $0 === peer })
    else { return }
    cancelContacts()
    var reordered = tiles
    reordered.swapAt(other, index)
    tiles = reordered
    select(tile)
  }

  func clearSelection() {
    showGrid()
    if showsTree { showsTree = false }
    selected?.deselect()
    selected = nil
  }

  func remove(_ tile: Monitor, releaseCloud: Bool = false) {
    clearSelection()
    stop(tile, releaseCloud: releaseCloud)
    tiles.removeAll { $0 === tile }
    if tiles.isEmpty { resetLayout() }
  }

  private func resetLayout() {
    freeLayout = false
    placement = FreeLayout()
    wallSpace = WallSpace()
  }

  private func stop(_ tile: Monitor, releaseCloud: Bool = false) {
    tile.disconnect()
    if tile.device.isCloud {
      devices.removeAll { $0.id == tile.selected }
      send(["type": releaseCloud ? "cloudRelease" : "cloudRemove", "serial": tile.selected])
    }
  }

  func stopAll() {
    showGrid()
    for tile in tiles { stop(tile) }
    tiles = []
    selected = nil
    showsTree = false
    resetLayout()
  }

  func select(_ tile: Monitor, enlarge: Bool = false) {
    guard tiles.contains(where: { $0 === tile }) else { return }
    if showsSwitcher { showsSwitcher = false }
    if enlarge || detail { setBroadcast(false) }
    let changed = selected !== tile
    if changed {
      actualWebSize = false
      selected?.deselect()
      selected = tile
      tile.didSelect()
    }
    if enlarge { detail = true }
    for item in tiles { item.visible = !detail || tile === item }
    if tile.isWeb { showsTree = false }
    if changed && showsTree { tile.readTree() }
  }

  func showGrid() {
    if showsSwitcher { showsSwitcher = false }
    setBroadcast(false)
    actualWebSize = false
    detail = false
    for item in tiles { item.visible = true }
  }

  func phaseChanged(_ tile: Monitor) {
    if tile.phase != .live {
      setBroadcast(false)
    } else if showsTree && selected === tile {
      tile.readTree()
    }
    liveCount = tiles.filter { $0.phase == .live }.count
  }

  func setBroadcast(_ enabled: Bool) {
    cancelContacts()
    broadcast = enabled && canBroadcast
  }

  func cancelContacts() {
    for tile in tiles { tile.screen.cancelContact() }
    for targets in contacts.values {
      for (tile, stream) in targets {
        tile.pointer(["stream": stream, "phase": "cancel", "x": 0, "y": 0])
      }
    }
    contacts.removeAll()
  }

  func route(_ source: Monitor, _ event: [String: Any]) {
    guard let phase = event["phase"] as? String else { return }
    let targets: [(Monitor, String)]
    if phase == "down" || phase == "wheel" {
      guard source.visible && source.screen.interactive, !broadcast || canBroadcast else { return }
      if selected !== source { select(source) }
      targets = (broadcast ? tiles : [source]).compactMap { tile in
        tile.screen.stream.map { (tile, $0) }
      }
      if phase == "down" { contacts[source.id] = targets }
    } else {
      targets = contacts[source.id] ?? []
      if phase == "cancel" || phase == "up" { contacts.removeValue(forKey: source.id) }
    }
    for (target, stream) in targets where stream == target.screen.stream {
      var input = event
      input["stream"] = stream
      target.pointer(input)
    }
  }
}
