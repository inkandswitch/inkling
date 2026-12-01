import Foundation
import Security

// Talk & Draw settings that belong to the iPad, not to one server: the API keys (in the Keychain) and an
// edited system prompt (in UserDefaults). The page saves them with the "tad" message (saveKeys /
// saveSystemPrompt); the coordinator injects them before the page loads as `window.__tadDevice`, so keys
// entered once work for every Inkling server (dev Mac, release, branch deploys).
//
// They're only injected into Inkling's own servers (see isTrustedHost), so a random URL typed into the
// server picker never receives them.

enum DeviceSettings {
  private static let service = "com.inkandswitch.inkling.talk-and-draw"
  private static let promptKey = "talkAndDraw.systemPrompt"

  static func key(_ name: String) -> String? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: name,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
    return String(data: data, encoding: .utf8)
  }

  static func setKey(_ name: String, _ value: String?) {
    let base: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: name,
    ]
    SecItemDelete(base as CFDictionary)
    guard let value, !value.isEmpty, let data = value.data(using: .utf8) else { return }
    var add = base
    add[kSecValueData as String] = data
    add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
    SecItemAdd(add as CFDictionary, nil)
  }

  static var systemPrompt: String? {
    get { UserDefaults.standard.string(forKey: promptKey) }
    set {
      if let newValue, !newValue.isEmpty { UserDefaults.standard.set(newValue, forKey: promptKey) }
      else { UserDefaults.standard.removeObject(forKey: promptKey) }
    }
  }

  /// Inkling's own servers: this Mac / local network (dev), and the release site and its branch deploys.
  static func isTrustedHost(_ url: URL) -> Bool {
    guard let host = url.host?.lowercased() else { return false }
    if host == "localhost" || host.hasSuffix(".local") || host.hasSuffix("inkling-release.netlify.app") { return true }
    let parts = host.split(separator: ".").compactMap { Int($0) }
    guard parts.count == 4 else { return false }
    return parts[0] == 10 || parts[0] == 127 || (parts[0] == 192 && parts[1] == 168) || (parts[0] == 172 && (16...31).contains(parts[1]))
  }

  /// JS that defines window.__tadDevice before the page's own scripts run.
  static func injectionScript() -> String {
    var settings: [String: Any] = [:]
    if let k = key("anthropic") { settings["anthropic"] = k }
    if let k = key("elevenlabs") { settings["elevenlabs"] = k }
    if let p = systemPrompt { settings["systemPrompt"] = p }
    let json = (try? JSONSerialization.data(withJSONObject: settings)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
    return "window.__tadDevice = \(json);"
  }
}
