import AppKit

/// Only the clicked picture accepts typing. Keep composition local until AppKit commits it.
@MainActor
class KeyboardSurface: NSView, NSTextInputClient {
  var onKeyboard: ((_ value: String, _ key: Bool) -> Void)?
  var onKeyboardBlur: (() -> Void)?
  var keyboardAllowed = false {
    didSet { if !keyboardAllowed { releaseKeyboard() } }
  }
  private var anchor: NSPoint?
  private var marked = ""
  private var selection = NSRange(location: 0, length: 0)

  override var acceptsFirstResponder: Bool { keyboardAllowed && anchor != nil }
  private var typing: Bool {
    acceptsFirstResponder && window?.isKeyWindow == true && window?.firstResponder === self
  }

  func focusKeyboard(at point: NSPoint) {
    guard keyboardAllowed, let window else { return }
    anchor = point
    if !window.makeFirstResponder(self) { anchor = nil }
  }

  private func clearFocus() {
    guard anchor != nil else { return }
    anchor = nil
    unmarkText()
    inputContext?.discardMarkedText()
    onKeyboardBlur?()
  }

  func releaseKeyboard() {
    clearFocus()
    if window?.firstResponder === self { window?.makeFirstResponder(nil) }
  }

  override func resignFirstResponder() -> Bool {
    clearFocus()
    return super.resignFirstResponder()
  }

  override func keyDown(with event: NSEvent) {
    guard typing, event.modifierFlags.intersection([.command, .control]).isEmpty else {
      super.keyDown(with: event)
      return
    }
    if !hasMarkedText() {
      let keys: [UInt16: String] = [
        36: "Enter", 76: "Enter", 51: "Backspace", 117: "Delete", 48: "Tab",
        123: "ArrowLeft", 124: "ArrowRight", 125: "ArrowDown", 126: "ArrowUp",
        115: "Home", 119: "End", 116: "PageUp", 121: "PageDown",
      ]
      if let key = keys[event.keyCode] {
        guard event.modifierFlags.intersection([.option, .shift]).isEmpty else { return }
        onKeyboard?(key, true)
        return
      }
      if event.keyCode == 53 {
        releaseKeyboard()
        super.keyDown(with: event)
        return
      }
    }
    interpretKeyEvents([event])
  }

  private func plain(_ value: Any) -> String {
    (value as? NSAttributedString)?.string ?? (value as? String) ?? ""
  }

  func insertText(_ string: Any, replacementRange: NSRange) {
    unmarkText()
    let text = plain(string)
    // Format scalars such as the zero-width joiner belong to composed emoji.
    guard typing, !text.isEmpty,
      !text.unicodeScalars.contains(where: { $0.properties.generalCategory == .control })
    else {
      return
    }
    onKeyboard?(text, false)
  }

  func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
    guard typing else { return }
    marked = plain(string)
    selection = selectedRange
  }
  func unmarkText() {
    marked = ""
    selection = NSRange(location: 0, length: 0)
  }
  func hasMarkedText() -> Bool { !marked.isEmpty }
  func markedRange() -> NSRange {
    NSRange(location: marked.isEmpty ? NSNotFound : 0, length: marked.utf16.count)
  }
  func selectedRange() -> NSRange { selection }
  func validAttributesForMarkedText() -> [NSAttributedString.Key] { [] }
  func attributedSubstring(forProposedRange range: NSRange, actualRange: NSRangePointer?)
    -> NSAttributedString?
  { nil }
  func characterIndex(for point: NSPoint) -> Int { NSNotFound }
  func firstRect(forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
    guard let window, let anchor else { return .zero }
    let caret = NSRect(origin: anchor, size: NSSize(width: 1, height: 18))
    return window.convertToScreen(convert(caret, to: nil))
  }
}
