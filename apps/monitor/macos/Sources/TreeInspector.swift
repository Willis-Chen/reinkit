import SwiftUI

struct TreeInspector: View {
  @ObservedObject var model: Monitor
  @State private var query = ""
  let close: () -> Void

  private var matches: [TreeNode] {
    query.isEmpty
      ? model.tree
      : model.tree.filter {
        $0.name.localizedCaseInsensitiveContains(query)
          || $0.role.localizedCaseInsensitiveContains(query)
      }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Label("UI 树", systemImage: "list.bullet.indent").font(.headline)
        Text("\(model.tree.count) 个节点").font(.caption).foregroundStyle(.secondary)
        Spacer()
        Button {
          model.readTree()
        } label: {
          Label("刷新", systemImage: "arrow.clockwise")
        }.disabled(model.phase != .live || model.treePending || model.installing || model.rotating)
        Button(action: close) {
          Image(systemName: "xmark").foregroundStyle(.secondary)
        }.buttonStyle(IconButtonStyle()).accessibilityLabel("关闭 UI 树")
      }.padding(.horizontal, 14).frame(height: 46)
      HStack(spacing: 7) {
        Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
        TextField("搜索名称或控件类型", text: $query).textFieldStyle(.plain)
        if !query.isEmpty {
          Button {
            query = ""
          } label: {
            Image(systemName: "xmark.circle.fill")
          }
          .buttonStyle(.plain).accessibilityLabel("清空搜索")
        }
      }.padding(8).background(.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 7))
        .padding(.horizontal, 14).padding(.bottom, 12)
      Divider()
      if model.treePending {
        ProgressView("正在读取当前界面…").frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if matches.isEmpty {
        Text(model.tree.isEmpty ? (model.treeError ?? "暂无可见节点，刷新可读取当前界面。") : "没有匹配的节点")
          .foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity).padding()
      } else {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 2) {
            ForEach(matches) { row in
              nodeRow(row)
            }
          }.padding(8)
        }
        if let error = model.treeError {
          Text(error).font(.callout).foregroundStyle(.secondary).padding(12)
        }
      }
      Divider()
      VStack(alignment: .leading, spacing: 10) {
        Toggle("在画面上高亮", isOn: $model.highlighted).toggleStyle(.switch)
          .accessibilityLabel("在画面上高亮").accessibilityIdentifier("monitor.highlight")
        if let row = model.selectedNode {
          Text(verbatim: row.name.isEmpty ? row.role : row.name)
            .font(.headline).lineLimit(3).textSelection(.enabled)
          Text("\(row.role)  ·  \(row.node.bounds.description)")
            .font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
        } else {
          Text(model.touchEnabled ? "选择节点查看范围。手形按钮可点按设备。" : "选择节点查看范围。当前会话仅可观看。")
            .font(.callout).foregroundStyle(.secondary)
        }
      }.padding(14)
    }.frame(width: 324).background(Color(red: 0.113, green: 0.115, blue: 0.145))
  }

  private func nodeRow(_ row: TreeNode) -> some View {
    let selected = model.selectedNode?.id == row.id
    let title = row.name.isEmpty ? row.role : row.name
    return HStack(spacing: 4) {
      Button {
        model.selectedNode = selected ? nil : row
      } label: {
        HStack(spacing: 6) {
          Image(systemName: row.node.clickable ? "circle.fill" : "circle")
            .font(.system(size: 6)).foregroundStyle(accent)
          Text(verbatim: row.role).font(.caption.monospaced()).foregroundStyle(accent)
          Text(verbatim: row.name).lineLimit(1).truncationMode(.middle)
          Spacer(minLength: 0)
        }.lineLimit(1).padding(.leading, CGFloat(min(row.depth, 10)) * 9)
          .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading).contentShape(Rectangle())
      }.buttonStyle(.plain).help(title).accessibilityLabel(
        "选择节点 " + (row.name.isEmpty ? row.role : row.role + " " + row.name)
      )
      .accessibilityAddTraits(selected ? .isSelected : [])
      if let ref = row.ref, model.touchEnabled {
        Button {
          model.pressNode(ref)
        } label: {
          Image(systemName: "hand.tap").frame(width: 22, height: 22)
        }.buttonStyle(.borderless).disabled(model.treeObservation == nil)
          .help("点按此设备上的控件")
          #if SMOKE
            .background(InspectorPressAnchor(ref: ref).allowsHitTesting(false))
          #endif
          .accessibilityLabel("点按 " + title)
      }
    }.padding(.horizontal, 6)
      .background(selected ? accent.opacity(0.21) : .clear, in: RoundedRectangle(cornerRadius: 6))
  }
}
