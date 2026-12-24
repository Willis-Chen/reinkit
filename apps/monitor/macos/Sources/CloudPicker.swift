import CoreImage
import SwiftUI

@MainActor
final class CloudCatalog: ObservableObject {
  @Published var platform = DevicePlatform.android
  @Published var mine = false
  @Published var query = ""
  @Published private(set) var page = 1
  @Published private(set) var total = 0
  @Published private(set) var pageSize = 24
  @Published private(set) var items: [CloudItem] = []
  @Published private(set) var loading = false
  @Published private(set) var adding: String?
  @Published private(set) var login: URL?
  @Published private(set) var error: String?
  @Published private(set) var completed = false
  private var request: String?
  private var search: Task<Void, Never>?

  func reset() {
    search?.cancel()
    request = nil
    loading = false
    adding = nil
    login = nil
    error = nil
    completed = false
    items = []
    total = 0
  }

  func cancel(_ fleet: Fleet) {
    if request != nil { fleet.send(["type": "cloudCancel"]) }
    reset()
  }

  func load(_ fleet: Fleet, page: Int = 1, debounce: Bool = false, signIn: Bool = false) {
    guard adding == nil else { return }
    cancel(fleet)
    self.page = page
    let key = UUID().uuidString
    request = key
    loading = true
    search = Task { [weak self, weak fleet] in
      if debounce { try? await Task.sleep(for: .milliseconds(320)) }
      guard !Task.isCancelled, let self, let fleet, request == key else { return }
      if signIn {
        fleet.send(["type": "cloudLogin", "request": key])
      } else {
        fleet.send([
          "type": "cloudList", "request": key, "platform": platform.rawValue,
          "query": query.trimmingCharacters(in: .whitespacesAndNewlines), "mine": mine,
          "page": page,
        ])
      }
    }
  }

  func receive(_ event: Event, fleet: Fleet) {
    guard event.request == request else { return }
    loading = false
    switch event.type {
    case "cloudLogin":
      if let text = event.url, let url = URL(string: text), url.scheme == "https", url.host != nil {
        login = url
      } else {
        error = "无法打开登录页，请重试。"
      }
    case "cloudSignedIn":
      load(fleet)
    case "cloudPage":
      login = nil
      items = event.items ?? []
      total = event.total ?? 0
      pageSize = max(1, event.pageSize ?? 24)
      error = event.message
    default: break
    }
  }

  func add(_ item: CloudItem, fleet: Fleet) {
    guard let request, adding == nil, items.contains(where: { $0.id == item.id }) else { return }
    adding = item.serial
    error = nil
    fleet.send(["type": "cloudAdd", "request": request, "serial": item.serial])
  }

  func added(_ message: String?) {
    adding = nil
    error = message
    completed = message == nil
  }
}

struct CloudPicker: View {
  @ObservedObject var fleet: Fleet
  @ObservedObject var catalog: CloudCatalog

  var body: some View {
    VStack(spacing: 12) {
      if let url = catalog.login {
        VStack(spacing: 14) {
          Text("扫码登录云真机").font(.headline)
          if let code = qr(url) {
            let side = CGFloat(code.width * max(1, 224 / code.width))
            Image(decorative: code, scale: 1).resizable().interpolation(.none)
              .frame(width: side, height: side).padding(24).background(
                .white, in: RoundedRectangle(cornerRadius: 12))
          }
          Link("在浏览器中登录", destination: url)
          Button("返回设备列表") { catalog.load(fleet) }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        HStack(spacing: 12) {
          Picker("平台", selection: $catalog.platform) {
            Text("Android").tag(DevicePlatform.android)
            Text("鸿蒙").tag(DevicePlatform.harmony)
          }.frame(width: 152)
          Picker("范围", selection: $catalog.mine) {
            Text("空闲设备").tag(false)
            Text("我的占用").tag(true)
          }.frame(width: 170)
          HStack(spacing: 6) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("搜索型号或序列号", text: $catalog.query)
              .textFieldStyle(.plain).onSubmit { catalog.load(fleet) }
            if !catalog.query.isEmpty {
              Button {
                catalog.query = ""
              } label: {
                Image(systemName: "xmark.circle.fill")
              }
              .buttonStyle(.plain).accessibilityLabel("清空搜索")
            }
          }.padding(.horizontal, 9).frame(height: 27)
            .background(.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 7))
        }.pickerStyle(.segmented).labelsHidden().disabled(catalog.adding != nil)

        Group {
          if catalog.loading {
            ProgressView("正在查找云真机…").controlSize(.small)
          } else if catalog.items.isEmpty {
            VStack(spacing: 12) {
              Image(systemName: catalog.error == nil ? "cloud" : "exclamationmark.icloud").font(
                .title)
              Text(
                catalog.error
                  ?? (catalog.query.isEmpty
                    ? (catalog.mine ? "暂无占用中的设备" : "暂无空闲设备") : "未找到匹配的设备"))
              if catalog.error != nil {
                HStack {
                  Button("重试") { catalog.load(fleet) }
                  Button("扫码登录") { catalog.load(fleet, signIn: true) }.buttonStyle(
                    .borderedProminent)
                }
              }
            }
          } else {
            ScrollView {
              LazyVStack(spacing: 0) {
                ForEach(catalog.items) { item in
                  row(item)
                  if item.id != catalog.items.last?.id { Divider() }
                }
              }.padding(.horizontal, 14)
            }.id(catalog.page)
          }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
          .background(.white.opacity(0.045), in: RoundedRectangle(cornerRadius: 10))
        if let error = catalog.error, !catalog.items.isEmpty {
          Label(error, systemImage: "exclamationmark.circle").foregroundStyle(.orange)
        }
        HStack {
          VStack(alignment: .leading, spacing: 4) {
            Text(catalog.mine ? "沿用原占用期限。点设备旁的 × 归还。" : "使用中自动续期，退出保留占用。点设备旁的 × 归还。")
            if catalog.platform == .android { Text("先投屏，再后台准备 Companion。可取消安装。") }
          }.font(.caption).foregroundStyle(.secondary)
          Spacer()
          if !catalog.loading && (catalog.total > 0 || catalog.page > 1) {
            let pages = max(1, (catalog.total + catalog.pageSize - 1) / catalog.pageSize)
            Text("共 \(catalog.total) 台").foregroundStyle(.secondary)
            Button {
              catalog.load(fleet, page: catalog.page - 1)
            } label: {
              Image(systemName: "chevron.left")
            }.disabled(catalog.page == 1).accessibilityLabel("上一页")
            Text("\(catalog.page) / \(pages)").monospacedDigit()
            Button {
              catalog.load(fleet, page: catalog.page + 1)
            } label: {
              Image(systemName: "chevron.right")
            }.disabled(catalog.page >= pages).accessibilityLabel("下一页")
          }
        }.frame(minHeight: 34).disabled(catalog.adding != nil)
      }
    }
    .onAppear { catalog.load(fleet) }
    .onDisappear { catalog.cancel(fleet) }
    .onChange(of: catalog.query) { catalog.load(fleet, debounce: true) }
    .onChange(of: catalog.platform) { catalog.load(fleet) }
    .onChange(of: catalog.mine) { catalog.load(fleet) }
  }

  private func row(_ item: CloudItem) -> some View {
    let existing = fleet.online.contains { $0.isCloud && $0.serial == item.serial }
    return HStack(spacing: 12) {
      Image(systemName: "iphone").font(.title2).foregroundStyle(accent)
      VStack(alignment: .leading, spacing: 4) {
        Text(verbatim: item.model).font(.headline)
        Text(verbatim: item.serial).font(.caption.monospaced()).foregroundStyle(.secondary)
      }.lineLimit(1).truncationMode(.middle).help(item.serial)
      Spacer()
      Text(verbatim: item.platform.title + " " + item.version).foregroundStyle(.secondary)
        .lineLimit(1)
      if catalog.adding == item.id {
        ProgressView().controlSize(.small).frame(width: 62)
      } else {
        Button {
          catalog.add(item, fleet: fleet)
        } label: {
          Text(existing ? "定位" : (item.borrowed ? "接入" : "添加"))
            .fontWeight(.medium).foregroundStyle(accent)
            .frame(width: 56, height: 28)
            .background(accent.opacity(0.13), in: RoundedRectangle(cornerRadius: 7))
            .contentShape(Rectangle())
        }.buttonStyle(.plain).frame(width: 62).disabled(catalog.adding != nil)
          .accessibilityHint(item.model + " " + item.serial)
      }
    }.frame(height: 58)
  }

  private func qr(_ url: URL) -> CGImage? {
    guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
    filter.setValue(Data(url.absoluteString.utf8), forKey: "inputMessage")
    guard let image = filter.outputImage else { return nil }
    return CIContext().createCGImage(image, from: image.extent)
  }
}
