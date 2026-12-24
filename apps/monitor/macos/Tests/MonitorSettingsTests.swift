import Foundation

@main
enum MonitorSettingsTests {
  static func main() throws {
    let manager = FileManager.default
    let home = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try manager.createDirectory(at: home, withIntermediateDirectories: false)
    defer { try? manager.removeItem(at: home) }
    let suite = "dev.reinkit.test." + UUID().uuidString
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let settings = MonitorSettings(home: home, defaults: defaults)
    let root = home.appendingPathComponent(".reinkit")
    let directory = root.appendingPathComponent("config")
    let file = directory.appendingPathComponent("adb-sources.json")
    let original = ["adb://localhost:5038", "adbd://192.0.2.10:5555"]
    let mixed = original + ["hdc://localhost:8710", "hdcd://192.0.2.30:1234"]
    let empty = try settings.load()
    precondition(empty.isEmpty && !manager.fileExists(atPath: root.path))

    defaults.set(mixed, forKey: "adbSources")
    try manager.createSymbolicLink(at: root, withDestinationURL: home)
    do {
      _ = try settings.load()
      preconditionFailure("Followed a symbolic link")
    } catch {
      precondition(defaults.stringArray(forKey: "adbSources") == mixed)
    }
    try manager.removeItem(at: root)
    let migrated = try settings.load()
    precondition(migrated == original && defaults.object(forKey: "adbSources") == nil)
    for item in [root, directory, file] {
      let attributes = try manager.attributesOfItem(atPath: item.path)
      precondition(attributes[.posixPermissions] as? Int == (item == file ? 0o600 : 0o700))
    }
    try settings.save(mixed)
    let loaded = try MonitorSettings(home: home, defaults: defaults).load()
    precondition(loaded == original)
    try settings.save([])
    let cleared = try settings.load()
    precondition(cleared.isEmpty)

    let invalid = Data("invalid".utf8)
    try invalid.write(to: file)
    do {
      try settings.save(mixed)
      preconditionFailure("Overwrote a damaged file")
    } catch {
      let preserved = try Data(contentsOf: file)
      precondition(preserved == invalid)
    }
    print("PASS Monitor source settings, migration and privacy")
  }
}
