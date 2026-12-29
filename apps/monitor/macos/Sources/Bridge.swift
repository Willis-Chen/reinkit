import Foundation

enum DevicePlatform: String, Decodable {
  case android, harmony, ios, web
  var title: String {
    switch self {
    case .android: "Android"
    case .harmony: "HarmonyOS"
    case .ios: "iOS"
    case .web: "Web"
    }
  }
}

struct Device: Decodable, Identifiable, Equatable {
  let platform: DevicePlatform
  let serial: String
  let targetId: String?
  let state: String
  let source: String?
  let model: String?
  let needsRuntime: Bool?
  let cloudOwned: Bool?
  var isCloud: Bool { cloudOwned != nil }
  var stopLabel: String { isCloud ? "断开投屏，保留占用" : "停止此台投屏" }
  var removeLabel: String { isCloud ? "归还云真机" : stopLabel }
  var id: String { targetId ?? serial }
  var available: Bool { state == "device" }
  var identifier: String {
    if isCloud { return (model ?? "云真机") + " · " + String(serial.suffix(5)) }
    if platform == .web { return (model ?? "Browser") + " · " + String(serial.suffix(6)) }
    if platform == .harmony { return serial }
    return platform == .ios && serial.hasPrefix("ios:") ? String(serial.dropFirst(4)) : id
  }
  var label: String {
    if platform == .ios, let model { return "iOS · \(model) · \(identifier)" }
    return platform.title + " · " + title
  }
  var title: String {
    switch state {
    case "unauthorized": return "\(identifier) · 未授权"
    case "offline": return "\(identifier) · 离线"
    default:
      if platform == .ios, let model { return "\(model) · \(identifier.suffix(4))" }
      return identifier
    }
  }
}

struct CloudItem: Decodable, Identifiable {
  let serial, model, version: String
  let platform: DevicePlatform
  let borrowed: Bool
  var id: String { serial }
}

struct InstalledPlugin: Decodable, Identifiable {
  struct Source: Decodable {
    let local, spec, registry: String?
  }
  let id, package, version: String
  let capabilities: [String]
  let enabled: Bool
  let source: Source
}

struct Event: Decodable {
  let available, bundledCloud, restartRequired: Bool?
  let plugins: [InstalledPlugin]?
  let items: [CloudItem]?
  let request, url: String?
  let total, pageSize: Int?
  let treeRequest: String?
  let unavailable: [DevicePlatform]?
  let type: String
  let id: Int?
  let devices: [Device]?
  let failed: [String]?
  let localAdbStopped, adbMissing: Bool?
  let pending, retryable: Bool?
  let nodes: [RemoteNode]?
  let observationId: String?
  let message, quality, codec, label, stream: String?
  let width, height: Int?
  let parameters: [Data]?
  let pts: Int64?
  let gap, enabled, touch, text: Bool?
  let surfaces: [String]?
  let surfaceId, access, serial, address: String?
  let keys: [String]?
}

private enum PipeError: Error {
  case malformed
}

// The reader runs for the whole session. Drain Foundation's temporary read
// buffers after each packet, including during continuous playback.
func readPacket(from pipe: FileHandle) throws -> (Event, Data)? {
  try autoreleasepool {
    let prefix = pipe.readData(ofLength: 8)
    if prefix.isEmpty { return nil }
    guard prefix.count == 8 else { throw PipeError.malformed }
    func size(_ index: Int) -> Int {
      prefix.withUnsafeBytes {
        Int($0.loadUnaligned(fromByteOffset: index, as: UInt32.self).bigEndian)
      }
    }
    let header = size(0)
    let length = size(4)
    guard header > 0, header <= 1_048_576, length <= 9 * 1024 * 1024 else {
      throw PipeError.malformed
    }
    let event = try JSONDecoder().decode(Event.self, from: pipe.readData(ofLength: header))
    let data = length == 0 ? Data() : pipe.readData(ofLength: length)
    guard data.count == length else { throw PipeError.malformed }
    return (event, data)
  }
}

@MainActor
final class Bridge {
  static var simulatorRuntime: String? {
    guard let resources = Bundle.main.resourceURL else { return nil }
    let bundled = resources.appendingPathComponent("node_modules/@reinkit/ios/src/main.mjs")
    return FileManager.default.fileExists(atPath: bundled.path)
      ? bundled.path : resources.appendingPathComponent("ios/src/main.mjs").path
  }

  private let child = Process()
  private let input = Pipe()
  private let output = Pipe()

  func start(
    receive: @escaping @MainActor (Event, Data) -> Void, closed: @escaping @MainActor () -> Void
  ) throws {
    guard let resources = Bundle.main.resourceURL else { throw PipeError.malformed }
    child.executableURL = Bundle.main.executableURL?.deletingLastPathComponent()
      .appendingPathComponent("node")
    // Frame and RPC parsing produces short-lived objects. Bound V8's young
    // generation without limiting the old generation or external media buffers.
    child.arguments = [
      "--max-semi-space-size=16", resources.appendingPathComponent("service/main.js").path,
    ]
    #if SMOKE
      if CommandLine.arguments.contains("--default-heap") { child.arguments?.removeFirst() }
      if let seconds = Int(ProcessInfo.processInfo.environment["REINKIT_WALL_SECONDS"] ?? ""),
        seconds > 0
      {
        child.arguments?.insert(
          contentsOf: [
            "--import", resources.appendingPathComponent("monitor-memory.mjs").absoluteString,
          ], at: 0)
      }
    #endif
    child.standardInput = input
    child.standardOutput = output
    child.currentDirectoryURL = resources
    var env = ProcessInfo.processInfo.environment
    env.removeValue(forKey: "NODE_OPTIONS")
    env.removeValue(forKey: "NODE_PATH")
    env["PATH"] = (env["PATH"] ?? "/usr/bin:/bin") + ":/opt/homebrew/bin:/usr/local/bin"
    env["REINKIT_IOS_SIMULATOR_RUNTIME"] = Self.simulatorRuntime
    child.environment = env
    try child.run()
    let reader = output.fileHandleForReading
    DispatchQueue.global(qos: .userInitiated).async {
      // Synchronous handoff backpressures the pipe even during a UI stall.
      do {
        while let (event, data) = try readPacket(from: reader) {
          DispatchQueue.main.sync { receive(event, data) }
        }
      } catch {
        reader.closeFile()
      }
      DispatchQueue.main.async { closed() }
    }
  }

  func send(_ command: [String: Any]) throws {
    guard child.isRunning else { throw PipeError.malformed }
    var bytes = try JSONSerialization.data(withJSONObject: command)
    bytes.append(10)
    try input.fileHandleForWriting.write(contentsOf: bytes)
  }

  func close() {
    input.fileHandleForWriting.closeFile()
  }
}
