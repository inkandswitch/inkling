import UIKit
import WebKit

// Creates and configures the WKWebView, and handles everything it needs from the native side:
// navigation, messages from JS, and JS dialogs (alert / confirm / prompt). Derived from PlayBook's
// WebViewCoordinator.
//
// JS → native messages (window.webkit.messageHandlers[name].postMessage(body)):
//   "hapticImpact"              a light haptic (pencil feedback)
//   "selectServer"              go back to the Select Server screen
// Native → JS: window.wrapperEvents([...]) (touches), window.pencilSqueeze/pencilTap.

class WebViewCoordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler, WKUIDelegate {
  let parent: WrapperWebView
  var runJS: (String) -> Void = { _ in }
  var feedback: UICanvasFeedbackGenerator?
  var touchInputOverlay: InputCaptureView?
  weak var webView: WKWebView?

  init(_ parent: WrapperWebView) { self.parent = parent }

  let messageNames = ["hapticImpact", "selectServer"]

  func setupWebView() -> WKWebView {
    let contentController = WKUserContentController()
    // Weak proxy: WKUserContentController retains its handlers, which would otherwise leak us.
    messageNames.forEach { contentController.add(WeakScriptMessageHandler(self), name: $0) }

    let config = WKWebViewConfiguration()
    config.userContentController = contentController
    // The page never gets DOM touches (the input overlay takes them), so it never has a "user
    // gesture" to unlock audio: let it play media without one.
    config.mediaTypesRequiringUserActionForPlayback = []
    config.allowsInlineMediaPlayback = true

    let webView = InklingWebView(frame: .zero, configuration: config)
    webView.isInspectable = true // Safari > Develop > [iPad] to debug
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.isOpaque = false
    webView.backgroundColor = .clear
    self.webView = webView

    // Inkling is a fixed, full-screen page: never let the web view scroll. (When a text field gets
    // focus, WebKit still scrolls it into view above the keyboard; keyboardWillHide puts it back.)
    webView.scrollView.isScrollEnabled = false
    webView.scrollView.bounces = false
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    NotificationCenter.default.addObserver(self, selector: #selector(keyboardWillHide), name: UIResponder.keyboardWillHideNotification, object: nil)

    self.feedback = UICanvasFeedbackGenerator(view: webView)
    self.runJS = { [weak webView] js in webView?.evaluateJavaScript(js) }

    // The input overlay sits in front of the WKWebView and takes all touches (except over areas the
    // page marks as HTML UI), so WKWebView's gesture recognizers never interfere with pencil + fingers.
    let touchOverlay = InputCaptureView(sendJS: self.runJS)
    touchOverlay.frame = webView.bounds
    touchOverlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    webView.addSubview(touchOverlay)
    self.touchInputOverlay = touchOverlay

    return webView
  }

  /// The keyboard is going away: scroll the page back to where it belongs (WebKit doesn't).
  @objc func keyboardWillHide(_ note: Notification) {
    guard let scrollView = webView?.scrollView else { return }
    scrollView.setContentOffset(.zero, animated: true)
  }

  func teardownWebView(_ webView: WKWebView) {
    NotificationCenter.default.removeObserver(self, name: UIResponder.keyboardWillHideNotification, object: nil)
    touchInputOverlay?.teardown()
    touchInputOverlay?.removeFromSuperview()

    webView.configuration.userContentController.removeAllScriptMessageHandlers()
    webView.navigationDelegate = nil
    webView.uiDelegate = nil

    self.runJS = { _ in }
    self.feedback = nil
    self.touchInputOverlay = nil
  }

  // MARK: - Navigation

  func webView(_ wv: WKWebView, didFinish nav: WKNavigation!) { parent.loading = false }

  // If loading fails, go back to the Select Server view and show the error.
  func webView(_ wv: WKWebView, didFail nav: WKNavigation!, withError error: Error) { parent.error = error }
  func webView(_ wv: WKWebView, didFailProvisionalNavigation nav: WKNavigation!, withError error: Error) { parent.error = error }

  // Ignore certificate errors, so a dev server can use a self-signed cert (https makes the page a
  // secure context, which unlocks more web APIs).
  func webView(_ wv: WKWebView, respondTo challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    guard let trust = challenge.protectionSpace.serverTrust else { return (.performDefaultHandling, nil) }
    return (.useCredential, URLCredential(trust: trust))
  }

  // If the web content process dies (e.g. memory pressure), reload instead of showing a blank page.
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

  // MARK: - Messages from JS

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    switch message.name {
    case "hapticImpact":
      feedback?.pathCompleted(at: .zero)
    case "selectServer":
      parent.savedData.url = "" // sends us back to the Select Server view
    default:
      break
    }
  }

  // MARK: - JS dialogs (WKUIDelegate)

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
    present(alert, orElse: completionHandler)
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
    alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
    present(alert) { completionHandler(false) }
  }

  func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
    let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
    alert.addTextField { field in
      field.text = defaultText
      field.autocorrectionType = .no
      field.autocapitalizationType = .none
      field.spellCheckingType = .no
    }
    alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
    alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in completionHandler(alert?.textFields?.first?.text) })
    present(alert) { completionHandler(nil) }
  }

  private func present(_ vc: UIViewController, orElse fallback: @escaping () -> Void) {
    guard let top = getTopViewController() else { return fallback() }
    top.present(vc, animated: true)
  }

  private func getTopViewController() -> UIViewController? {
    guard let scene = UIApplication.shared.connectedScenes.first(where: { $0 is UIWindowScene }) as? UIWindowScene,
          let window = scene.windows.first(where: { $0.isKeyWindow }) ?? scene.windows.first,
          let root = window.rootViewController else { return nil }
    var top = root
    while let presented = top.presentedViewController { top = presented }
    return top
  }
}

/// Forwards script messages to a delegate without retaining it.
final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
  weak var delegate: WKScriptMessageHandler?
  init(_ delegate: WKScriptMessageHandler) { self.delegate = delegate }
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    delegate?.userContentController(controller, didReceive: message)
  }
}
