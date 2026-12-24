import SwiftUI

/// A draft belongs to a single tab and stream. Never write back a location on focus loss.
struct WebNavigation: View {
  @ObservedObject var model: Monitor
  let width: CGFloat
  let scale: String
  let info: String
  let toggleSize: () -> Void
  @State private var draft: String?
  @FocusState private var editing: Bool
  private var enabled: Bool {
    model.access == "held" && model.phase == .live && model.screen.interactive
  }

  var body: some View {
    HStack(spacing: 5) {
      navigation("back", "后退", "chevron.left")
      if width >= 380 {
        navigation("forward", "前进", "chevron.right")
        navigation("reload", "重新加载", "arrow.clockwise")
      }
      if width >= 120 {
        TextField(
          "网址", text: Binding(get: { draft ?? model.address }, set: { draft = $0 })
        )
        .textFieldStyle(.plain).font(.system(size: 11)).lineLimit(1)
        .padding(.horizontal, 7).frame(height: 18)
        .background(.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 5))
        .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(editing ? accent : .clear))
        .focused($editing).disabled(!enabled).foregroundStyle(.primary)
        .accessibilityLabel("网页地址").accessibilityIdentifier("monitor.web.address.\(model.id)")
        .help(enabled ? "输入已授权网站的网址，按回车访问。显示地址省略查询参数和片段。" : "只读 · " + model.address)
        .onChange(of: editing) { if !editing { draft = nil } }
        .onSubmit {
          let url = (draft ?? model.address).trimmingCharacters(in: .whitespacesAndNewlines)
          editing = false
          if url == model.address {
            model.webNavigate("reload")
          } else if !url.isEmpty {
            model.webNavigate("navigate", url: url)
          }
        }
        .onExitCommand { editing = false }
        .onChange(of: model.screen.stream) { editing = false }
      }
      if width >= 570 {
        Text(model.resolution).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
          .fixedSize().help(info)
      }
      if width >= 455 && !scale.isEmpty {
        Button(scale, action: toggleSize).buttonStyle(.borderless).font(.caption.monospacedDigit())
          .fixedSize().accessibilityLabel("切换网页大小 " + scale).help(info)
      }
      if width >= 260 {
        WebActions(model: model).controlSize(.small)
      } else if model.access == "held" {
        Button("交还") { model.takeover(false) }.controlSize(.small).fixedSize()
      } else if model.access == "available" {
        Button("接管") {
          model.fleet?.select(model)
          model.takeover(true)
        }.controlSize(.small).fixedSize().disabled(model.phase != .live)
      } else {
        Text(model.access == "busy" ? "占用" : "只读").font(.caption).fixedSize()
      }
    }
    .padding(.horizontal, 6).frame(maxWidth: .infinity).frame(height: WallLayout.footer)
    .background(Color(red: 0.135, green: 0.14, blue: 0.17))
  }

  private func navigation(_ operation: String, _ title: String, _ icon: String) -> some View {
    Button {
      editing = false
      model.webNavigate(operation)
    } label: {
      Image(systemName: icon).font(.system(size: 11, weight: .medium)).frame(width: 18, height: 20)
        .contentShape(Rectangle())
    }.buttonStyle(.plain).disabled(!enabled)
      .accessibilityLabel(title).accessibilityIdentifier("monitor.web.\(model.id).\(operation)")
      .help(title)
  }
}
