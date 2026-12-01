import SwiftUI

// The Inkling wrapper: a full-screen WKWebView that loads the Inkling web app from a server you pick,
// and forwards pencil + multi-touch input into it. Derived from Ivy's PlayBook wrapper.
//
// Picking the server: the Select Server screen appears on first launch, when loading fails, when the
// web app asks for it, or if you force-quit and relaunch within 10 seconds. `run-on-ipad.sh` can also
// set it with the `-inklingURL <url>` launch argument.

struct Server {
  let name: String
  let url: String
}

let prodServers: [Server] = [
  Server(name: "Release", url: "https://inkling-release.netlify.app")
]

let devServers: [Server] = [
  Server(name: "Alex's Mac", url: "http://awarth.local:5173")
]

class SavedData: ObservableObject {
  @AppStorage("url") var url = ""
  @AppStorage("customURL") var customURL = "http://"
  @AppStorage("useCache") var useCache = false
  @AppStorage("forceHttps") var forceHttps = false
  @AppStorage("lastLaunch") var lastLaunch = Date()
}

@main
struct InklingApp: App {
  @StateObject private var savedData = SavedData()

  init() {
    let defaults = UserDefaults.standard
    // If you force-quit the app and relaunch within 10 seconds, show the Select Server screen.
    if let lastLaunch = defaults.object(forKey: "lastLaunch") as? Date, Date().timeIntervalSince(lastLaunch) < 10 {
      defaults.set("", forKey: "url")
    }
    defaults.set(Date(), forKey: "lastLaunch")

    // `-inklingURL <url>` (from run-on-ipad.sh) picks the server and is remembered for later launches.
    let args = ProcessInfo.processInfo.arguments
    if let i = args.firstIndex(of: "-inklingURL"), i + 1 < args.count {
      defaults.set(args[i + 1], forKey: "url")
    }

    SpeechBridge.configurePlaybackSession()
  }

  var body: some Scene {
    WindowGroup {
      AppView()
        .environmentObject(savedData)
        .ignoresSafeArea() // Allow views to stretch right to the edges
        .statusBarHidden() // Hide the status bar at the top
        .persistentSystemOverlays(.hidden) // Hide the home indicator at the bottom
        .defersSystemGestures(on: .all) // Block the first swipe from the top
      // UIRequiresFullScreen is set in the project settings, so we're opted out of multitasking.
    }
  }
}

struct AppView: View {
  @EnvironmentObject var savedData: SavedData
  @State private var loading = true
  @State private var error: Error?

  var body: some View {
    ZStack {
      if error == nil, let url = makeURL(savedData.url) {
        WrapperWebView(url: url, error: $error, loading: $loading)
          .opacity(loading ? 0 : 1) // The WebView is opaque white while loading, which sucks in dark mode
        if loading {
          VStack(spacing: 20) {
            Text("Loading \(url.absoluteString)").foregroundColor(.gray).font(.headline)
            ProgressView()
          }
        }
      } else {
        SelectServerView(error: $error)
      }
    }
    .onChange(of: savedData.url) { loading = true }
  }

  // We store the url as a string, but turn it into a URL before passing it to the WrapperWebView,
  // because if it's invalid we should show the SelectServerView instead.
  func makeURL(_ url: String) -> URL? {
    guard !url.isEmpty else { return nil }
    let str = savedData.forceHttps ? url.replacingOccurrences(of: "http://", with: "https://") : url
    guard let u = URL(string: str), u.scheme != nil, u.host != nil else { return nil }
    return u
  }
}
