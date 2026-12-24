import Foundation

/// Only operator-added Android sources persist. Never store grants or live device state.
struct MonitorSettings {
  private let root: URL
  private let defaults: UserDefaults
  private var directory: URL { root.appendingPathComponent("config", isDirectory: true) }
  private var file: URL { directory.appendingPathComponent("adb-sources.json") }

  init(home: URL? = nil, defaults: UserDefaults = .standard) {
    let user =
      home ?? ProcessInfo.processInfo.environment["HOME"].map { URL(fileURLWithPath: $0) }
      ?? FileManager.default.homeDirectoryForCurrentUser
    root = user.appendingPathComponent(".reinkit", isDirectory: true)
    self.defaults = defaults
  }

  static func android(_ sources: [String]) -> [String] {
    sources.filter { $0.hasPrefix("adb://") || $0.hasPrefix("adbd://") }
  }

  private func exists(_ path: URL, directory: Bool) throws -> Bool {
    var info = stat()
    guard lstat(path.path, &info) == 0 else {
      if errno == ENOENT { return false }
      throw CocoaError(.fileReadNoPermission)
    }
    guard info.st_uid == getuid(), info.st_mode & 0o077 == 0,
      info.st_mode & S_IFMT == (directory ? S_IFDIR : S_IFREG)
    else { throw CocoaError(.fileReadNoPermission) }
    return true
  }

  private func stored() throws -> [String]? {
    guard try exists(root, directory: true), try exists(directory, directory: true),
      try exists(file, directory: false)
    else { return nil }
    return Self.android(try JSONDecoder().decode([String].self, from: Data(contentsOf: file)))
  }

  func load() throws -> [String] {
    if let sources = try stored() { return sources }
    guard let old = defaults.stringArray(forKey: "adbSources") else { return [] }
    let sources = Self.android(old)
    try save(sources)
    defaults.removeObject(forKey: "adbSources")
    return sources
  }

  func save(_ sources: [String]) throws {
    // Keep unreadable or malformed settings intact so they can be repaired.
    _ = try stored()
    for folder in [root, directory] {
      if mkdir(folder.path, 0o700) != 0 && errno != EEXIST {
        throw CocoaError(.fileWriteNoPermission)
      }
      guard try exists(folder, directory: true) else { throw CocoaError(.fileWriteNoPermission) }
    }
    let temp = directory.appendingPathComponent(UUID().uuidString)
    let data = try JSONEncoder().encode(Self.android(sources))
    try data.write(to: temp, options: .withoutOverwriting)
    defer { try? FileManager.default.removeItem(at: temp) }
    guard chmod(temp.path, 0o600) == 0, rename(temp.path, file.path) == 0 else {
      throw CocoaError(.fileWriteNoPermission)
    }
  }
}
