import SwiftUI

@main
@MainActor
final class Application: NSObject, NSApplicationDelegate, NSWindowDelegate {
  let monitor = Fleet()
  var window: NSWindow?

  static func main() {
    signal(SIGPIPE, SIG_IGN)
    let delegate = Application()
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let name =
      Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
      ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String
      ?? "ReinKit Monitor"
    let menu = NSMenu()
    let appMenu = NSMenu()
    appMenu.addItem(
      withTitle: "设置…", action: #selector(showSettings), keyEquivalent: ","
    ).target = self
    appMenu.addItem(.separator())
    if Bundle.main.url(forResource: "reinkit", withExtension: nil) != nil {
      appMenu.addItem(
        withTitle: "启用 reinkit 命令行工具…", action: #selector(installCLI), keyEquivalent: ""
      ).target = self
      appMenu.addItem(.separator())
    }
    appMenu.addItem(
      withTitle: "退出 \(name)", action: #selector(NSApplication.terminate(_:)),
      keyEquivalent: "q")
    menu.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = appMenu
    let edit = NSMenu(title: "编辑")
    edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    menu.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = edit
    let windows = NSMenu(title: "窗口")
    windows.addItem(
      withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    windows.addItem(
      withTitle: "关闭", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    menu.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = windows
    NSApp.mainMenu = menu
    let window = MonitorWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1160, height: 760),
      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false
    )
    window.fleet = monitor
    window.delegate = self
    window.title = name
    window.isReleasedWhenClosed = false
    window.appearance = NSAppearance(named: .darkAqua)
    window.contentView = NSHostingView(rootView: MonitorView(model: monitor))
    window.setContentSize(NSSize(width: 1160, height: 760))
    window.center()
    window.makeKeyAndOrderFront(nil)
    self.window = window
    NSApp.activate(ignoringOtherApps: true)
    monitor.start()
    #if SMOKE
      Task { await smoke(monitor) }
    #endif
  }

  @objc private func showSettings() {
    guard let window, window.attachedSheet == nil else { return }
    window.makeKeyAndOrderFront(nil)
    monitor.showsSettings = true
  }

  @objc private func installCLI() {
    guard let source = Bundle.main.url(forResource: "reinkit", withExtension: nil) else { return }
    let fm = FileManager.default
    let bin = fm.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin")
    let target = bin.appendingPathComponent("reinkit")
    let alert = NSAlert()
    alert.messageText = "启用 reinkit 命令行工具"
    alert.informativeText = "将在 ~/.local/bin 创建指向本应用的链接。请先将应用移到应用程序目录。已有文件会保留。"
    alert.addButton(withTitle: "创建链接")
    alert.addButton(withTitle: "取消")
    guard alert.runModal() == .alertFirstButtonReturn else { return }
    let result = NSAlert()
    do {
      try fm.createDirectory(at: bin, withIntermediateDirectories: true)
      if (try? fm.destinationOfSymbolicLink(atPath: target.path)) != source.path {
        try fm.createSymbolicLink(at: target, withDestinationURL: source)
      }
      result.messageText = "命令行工具已启用"
      result.informativeText =
        "运行 ~/.local/bin/reinkit doctor 检查环境。将 ~/.local/bin 加入 PATH 后可直接运行 reinkit。"
    } catch {
      result.messageText = "无法创建链接"
      result.informativeText = error.localizedDescription
    }
    result.runModal()
  }

  func windowDidResignKey(_ notification: Notification) { monitor.cancelContacts() }
  func windowWillStartLiveResize(_ notification: Notification) { monitor.cancelContacts() }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard monitor.running || monitor.mcp.state != .stopped else { return .terminateNow }
    monitor.onExit = { sender.reply(toApplicationShouldTerminate: true) }
    monitor.shutdown()
    return .terminateLater
  }
}
