import SwiftUI
import WebKit

// Manages the lifecycle of the WKWebView that loads the Inkling web app, and its WebViewCoordinator.
// This is the idiomatic way to bridge UIKit and SwiftUI.

struct WrapperWebView: UIViewRepresentable {
  @EnvironmentObject var savedData: SavedData

  var url: URL
  @Binding var error: Error?
  @Binding var loading: Bool

  // The coordinator is the WKWebView's delegate for navigation, script messages, UI panels, etc.
  func makeCoordinator() -> WebViewCoordinator { WebViewCoordinator(self) }

  func makeUIView(context: Context) -> WKWebView {
    let webView = context.coordinator.setupWebView()

    // Pencil touches sometimes trigger a text edit menu, which blocks pencil input. Disable text interaction.
    webView.configuration.preferences.isTextInteractionEnabled = false

    // To keep things predictable, we either use the cache exclusively or not at all.
    let cachePolicy: URLRequest.CachePolicy = savedData.useCache ? .returnCacheDataDontLoad : .reloadIgnoringLocalAndRemoteCacheData
    webView.load(URLRequest(url: url, cachePolicy: cachePolicy))

    return webView
  }

  func updateUIView(_ webView: WKWebView, context: Context) {}

  // When the view is removed from the hierarchy, tear it down (or else we leak memory).
  static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
    webView.stopLoading()
    webView.removeFromSuperview()
    coordinator.teardownWebView(webView)
  }
}

/// Inkling's web view. iPadOS's three-finger editing gestures (swipe to undo, pinch to copy) are off
/// (unless `editingGestures` is set, e.g. while the page has text fields open): otherwise three
/// fingers on the canvas — a pseudo-mode gesture, say — make iOS cancel all of those touches.
final class InklingWebView: WKWebView {
  var editingGestures = false

  override var editingInteractionConfiguration: UIEditingInteractionConfiguration {
    editingGestures ? .default : .none
  }
}
