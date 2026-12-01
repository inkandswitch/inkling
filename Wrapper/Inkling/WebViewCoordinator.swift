import UIKit
import WebKit

// Creates and configures the WKWebView, and handles everything it needs from the native side:
// navigation, messages from JS, JS dialogs (alert / confirm / prompt — Talk & Draw asks for its API
// keys with prompt()), and media permissions. Derived from PlayBook's WebViewCoordinator.
//
// JS → native messages (window.webkit.messageHandlers[name].postMessage(body)):
//   "tad"          { op: ... }  Talk & Draw: speech recognition, which screen areas are HTML UI, and
//                              saving keys / the edited system prompt on the iPad (DeviceSettings)
//   "hapticImpact"              a light haptic (pencil feedback)
//   "selectServer"              go back to the Select Server screen
// Native → JS: window.wrapperEvents([...]) (touches), window.pencilSqueeze/pencilTap, window.tadNative({...}).

class WebViewCoordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler, WKUIDelegate {
  let parent: WrapperWebView
  var runJS: (String) -> Void = { _ in }
  var feedback: UICanvasFeedbackGenerator?
  var touchInputOverlay: InputCaptureView?
  var speech: SpeechBridge?
  var voice: NativeVoice?
  weak var webView: WKWebView?

  init(_ parent: WrapperWebView) { self.parent = parent }

  let messageNames = ["tad", "hapticImpact", "selectServer"]

  func setupWebView() -> WKWebView {
    let contentController = WKUserContentController()
    // Weak proxy: WKUserContentController retains its handlers, which would otherwise leak us.
    messageNames.forEach { contentController.add(WeakScriptMessageHandler(self), name: $0) }
    // Talk & Draw's keys and edited prompt, saved on this iPad, for Inkling's own servers only.
    if DeviceSettings.isTrustedHost(parent.url) {
      contentController.addUserScript(WKUserScript(source: DeviceSettings.injectionScript(), injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    let config = WKWebViewConfiguration()
    config.userContentController = contentController
    // Talk & Draw speaks (ElevenLabs audio / speechSynthesis) without a tap: the page never gets DOM
    // touches (the input overlay takes them), so it never has a "user gesture" to unlock audio.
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

    self.speech = SpeechBridge { [weak self] message in self?.sendToTad(message) }
    self.voice = NativeVoice { [weak self] message in self?.sendToTad(message) }
    // Get the one-time iOS permission prompts (speech, then mic) out of the way now, while Inkling
    // loads, rather than in the middle of the user's first question.
    self.speech?.prepare()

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
    speech?.cancel()

    webView.configuration.userContentController.removeAllScriptMessageHandlers()
    webView.navigationDelegate = nil
    webView.uiDelegate = nil

    self.runJS = { _ in }
    self.feedback = nil
    self.touchInputOverlay = nil
    self.speech = nil
    self.voice = nil
  }

  /** Sends a JSON object to the page's window.tadNative (Talk & Draw). */
  func sendToTad(_ message: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: message),
          let json = String(data: data, encoding: .utf8) else { return }
    runJS("if ('tadNative' in window) tadNative(\(json))")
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
    case "tad":
      guard let body = message.body as? [String: Any], let op = body["op"] as? String else { return }
      handleTad(op, body)
    case "hapticImpact":
      feedback?.pathCompleted(at: .zero)
    case "selectServer":
      parent.savedData.url = "" // sends us back to the Select Server view
    default:
      break
    }
  }

  private func handleTad(_ op: String, _ body: [String: Any]) {
    switch op {
    case "passthrough":
      // Screen areas (CSS px = points) covered by Talk & Draw's HTML UI: touches there go to the page.
      let rects = (body["rects"] as? [[String: Any]] ?? []).compactMap { r -> CGRect? in
        guard let x = (r["x"] as? NSNumber)?.doubleValue, let y = (r["y"] as? NSNumber)?.doubleValue,
              let w = (r["w"] as? NSNumber)?.doubleValue, let h = (r["h"] as? NSNumber)?.doubleValue else { return nil }
        return CGRect(x: x, y: y, width: w, height: h)
      }
      touchInputOverlay?.passthroughRects = rects
    case "textInput":
      // Text selection / the Paste menu are off normally (pencil strokes would trigger them), and on
      // while Talk & Draw's setup card or drawer is open, so keys can be pasted and prompts edited.
      let on = (body["on"] as? Bool) ?? false
      webView?.configuration.preferences.isTextInteractionEnabled = on
      (webView as? InklingWebView)?.editingGestures = on
    case "readClipboard":
      // The setup card's Paste button. iOS may ask once whether Inkling may paste from other apps.
      sendToTad(["type": "clipboard", "id": body["id"] ?? 0, "text": UIPasteboard.general.string ?? ""])
    case "saveKeys":
      guard let url = touchInputOverlay?.superview.flatMap({ ($0 as? WKWebView)?.url }), DeviceSettings.isTrustedHost(url) else { return }
      DeviceSettings.setKey("anthropic", body["anthropic"] as? String)
      DeviceSettings.setKey("elevenlabs", body["elevenlabs"] as? String)
    case "saveSystemPrompt":
      guard let url = touchInputOverlay?.superview.flatMap({ ($0 as? WKWebView)?.url }), DeviceSettings.isTrustedHost(url) else { return }
      DeviceSettings.systemPrompt = body["text"] as? String
    case "listenPrepare":
      speech?.prepare()
    case "listenStart":
      speech?.start(wantAudio: (body["audio"] as? Bool) ?? true)
    case "listenStop":
      speech?.stop()
    case "listenCancel":
      speech?.cancel()
    case "volume":
      voice?.reportVolume()
    case "listVoices":
      voice?.listVoices(id: body["id"] ?? 0)
    case "synthesize":
      voice?.synthesize(id: (body["id"] as? Int) ?? 0, text: (body["text"] as? String) ?? "",
                        voice: body["voice"] as? String, rate: body["rate"] as? Double)
    default:
      print("Unknown tad op: \(op)")
    }
  }

  // MARK: - JS dialogs and permissions (WKUIDelegate)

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

  // The page may use the mic (getUserMedia) in a browser-style fallback; grant without a second prompt
  // (iOS still asks once, using NSMicrophoneUsageDescription).
  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(.grant)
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
