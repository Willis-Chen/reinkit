import SwiftUI

/// A temporary list. Selecting a device leaves the video at the same position in the window.
struct DeviceSwitcher: View {
  @ObservedObject var fleet: Fleet
  @State private var query = ""
  @FocusState private var searching: Bool

  private var matches: [Monitor] {
    fleet.tiles.filter {
      query.isEmpty || $0.device.label.localizedCaseInsensitiveContains(query)
        || $0.selected.localizedCaseInsensitiveContains(query)
    }
  }

  private var available: [Device] {
    let projected = Set(fleet.tiles.map(\.selected))
    return fleet.devices.filter {
      !projected.contains($0.id)
        && (query.isEmpty || $0.label.localizedCaseInsensitiveContains(query)
          || $0.id.localizedCaseInsensitiveContains(query))
    }
  }

  var body: some View {
    let shown = matches
    let remaining = available
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
        TextField("搜索平台或设备编号", text: $query).textFieldStyle(.plain).focused($searching)
          .onSubmit {
            if query.isEmpty {
              fleet.showsSwitcher = false
            } else if let first = shown.first {
              fleet.select(first)
            } else if let first = remaining.first(where: \.available) {
              fleet.add(first.id)
            }
          }
        if !query.isEmpty {
          Button {
            query = ""
            searching = true
          } label: {
            Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
          }.buttonStyle(.plain).accessibilityLabel("清空搜索")
        }
        Button("取消") { fleet.showsSwitcher = false }.keyboardShortcut(.cancelAction)
          .buttonStyle(.plain).foregroundStyle(accent)
      }.padding(.horizontal, 6).frame(height: 26)
      Divider()
      if let warning = fleet.micWarning ?? fleet.discoveryError {
        Label(warning, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
      }
      if shown.isEmpty && remaining.isEmpty {
        Text("没有匹配的设备").foregroundStyle(.secondary)
          .frame(maxWidth: .infinity).padding(.vertical, 16)
      } else {
        ScrollViewReader { proxy in
          ScrollView {
            VStack(alignment: .leading, spacing: 3) {
              ForEach(shown) { tile in
                let current = tile === fleet.selected
                Button {
                  fleet.select(tile)
                } label: {
                  HStack(spacing: 10) {
                    Circle().fill(tile.phase == .live ? live : Color.secondary).frame(
                      width: 7, height: 7)
                    DeviceTitle(device: tile.device).font(.body.monospaced())
                    Spacer(minLength: 4)
                    if tile.phase != .live {
                      Text(tile.connected ? "连接中" : "已断开").font(.caption).foregroundStyle(
                        .secondary)
                    } else if !tile.touchEnabled || !tile.touchSupported {
                      Image(systemName: "eye").help("仅观看")
                    }
                    if current { Image(systemName: "checkmark").foregroundStyle(accent) }
                  }
                }
                .buttonStyle(DeviceRowStyle(selected: current))
                .accessibilityLabel("切换到 " + tile.device.label)
                .accessibilityAddTraits(current ? .isSelected : [])
                .id(tile.id)
              }
              if !remaining.isEmpty {
                Text("未投屏").font(.caption).foregroundStyle(.secondary).padding(.leading, 10)
                ForEach(remaining) { device in
                  Button {
                    fleet.add(device.id)
                  } label: {
                    HStack {
                      Image(systemName: "plus.circle")
                      DeviceTitle(device: device).font(.body.monospaced())
                    }.frame(maxWidth: .infinity, alignment: .leading)
                  }.buttonStyle(DeviceRowStyle(selected: false)).disabled(!device.available)
                    .accessibilityLabel("添加并切换到 " + device.label)
                }
              }
            }
          }.frame(
            height: min(
              420, CGFloat(shown.count + remaining.count) * 39 + (remaining.isEmpty ? 0 : 24))
          )
          .onChange(of: query, initial: true) {
            if let current = fleet.selected, shown.contains(where: { $0 === current }) {
              proxy.scrollTo(current.id)
            } else if let first = shown.first {
              proxy.scrollTo(first.id, anchor: .top)
            }
          }
        }
      }
    }
    .padding(12).frame(width: 288)
    .background(Color(red: 0.125, green: 0.126, blue: 0.155).opacity(0.97))
    .onAppear { searching = true }
  }
}

private struct DeviceRowStyle: ButtonStyle {
  let selected: Bool
  @State private var hovering = false
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .padding(.horizontal, 10).frame(height: 36)
      .background(
        selected ? accent.opacity(0.2) : Color.white.opacity(hovering ? 0.09 : 0),
        in: RoundedRectangle(cornerRadius: 7)
      )
      .contentShape(Rectangle())
      .opacity(configuration.isPressed ? 0.65 : 1)
      .onHover { hovering = $0 }
  }
}
