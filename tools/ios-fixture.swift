import UIKit

@main
final class Fixture: UIResponder, UIApplicationDelegate {}
@objc(FixtureScene)
final class FixtureScene: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private let status = UILabel()
  private var taps = 0

  func scene(
    _ scene: UIScene, willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let scene = scene as? UIWindowScene else { return }
    let window = UIWindow(windowScene: scene)
    self.window = window
    let page = UIViewController()
    window.rootViewController = page
    let area = window.bounds
    page.view.backgroundColor = .systemBackground
    func row(_ y: CGFloat) -> CGRect {
      CGRect(x: 28, y: area.height * y - 28, width: area.width - 56, height: 56)
    }
    status.frame = row(0.14)
    status.text = "Ready"
    status.accessibilityIdentifier = "result"
    status.textAlignment = .center
    page.view.addSubview(status)
    let button = UIButton(type: .system)
    button.frame = row(0.25)
    button.configuration = .filled()
    button.setTitle("ReinKit button", for: .normal)
    button.accessibilityIdentifier = "tap"
    button.addTarget(self, action: #selector(tapped), for: .touchUpInside)
    page.view.addSubview(button)
    let pad = UILabel(frame: row(0.4))
    pad.text = "Press or swipe"
    pad.textAlignment = .center
    pad.accessibilityIdentifier = "hold"
    pad.isUserInteractionEnabled = true
    pad.backgroundColor = .secondarySystemBackground
    pad.addGestureRecognizer(UILongPressGestureRecognizer(target: self, action: #selector(held)))
    page.view.addSubview(pad)
    let entry = UITextField(frame: row(0.53))
    entry.borderStyle = .roundedRect
    entry.accessibilityIdentifier = "entry"
    entry.autocorrectionType = .no
    entry.autocapitalizationType = .none
    entry.addTarget(self, action: #selector(edited), for: .editingChanged)
    entry.addTarget(self, action: #selector(submitted), for: .editingDidEndOnExit)
    page.view.addSubview(entry)
    let pan = UIPanGestureRecognizer(target: self, action: #selector(swiped))
    page.view.addGestureRecognizer(pan)
    window.makeKeyAndVisible()

  }
  @objc private func tapped() {
    if status.text == "Submitted", let window {
      let page = UIViewController()
      let list = UIScrollView(frame: window.bounds)
      list.backgroundColor = .systemBackground
      list.accessibilityIdentifier = "rows"
      for index in 0..<80 {
        let label = UILabel(
          frame: CGRect(x: 20, y: index * 96, width: 240, height: 70))
        label.text = "Row \(index)"
        list.addSubview(label)
      }
      list.contentSize = CGSize(width: window.bounds.width, height: 80 * 96)
      page.view = list
      window.rootViewController = page
      return
    }
    taps += 1
    status.text = "Tap \(taps)"
  }
  @objc private func held(_ recognizer: UILongPressGestureRecognizer) {
    if recognizer.state == .began { status.text = "Held" }
  }
  @objc private func swiped(_ recognizer: UIPanGestureRecognizer) {
    if recognizer.state == .ended {
      let delta = recognizer.translation(in: recognizer.view)
      if abs(delta.y) > 24 { status.text = delta.y < 0 ? "Up" : "Down" }
    }
  }
  @objc private func submitted() { status.text = "Submitted" }
  @objc private func edited(_ entry: UITextField) {
    if entry.text == "updated" { status.text = "Replaced" }
    if entry.text == "" { status.text = "Cleared" }
    if entry.text == "reinkit" { status.text = "Edited" }
  }
}
