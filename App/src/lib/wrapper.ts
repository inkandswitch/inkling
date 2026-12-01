/**
 * Talking to the native iPad wrapper (Wrapper/Inkling). JS → native goes through
 * WKScriptMessageHandlers (`webkit.messageHandlers[name].postMessage(body)`); native → JS
 * calls window globals (see the comments next to each use).
 */

const handlers = () => (window as any).webkit?.messageHandlers

/** True when running inside the wrapper app (WKWebView with our message handlers). */
export function inWrapper(): boolean {
  return handlers()?.tad != null
}

/** Sends a message to the wrapper. Returns false when not in the wrapper or the handler is missing. */
export function send(name: string, body: unknown = name): boolean {
  try {
    const h = handlers()?.[name]
    if (!h) return false
    h.postMessage(body)
    return true
  } catch (err) {
    console.error("wrapper.send failed", name, err)
    return false
  }
}

// ---- the iOS clipboard (the setup card's Paste button) --------------------------------

let clipboardSeq = 0
const clipboardWaiters = new Map<number, (text: string) => void>()

/** Reads the iOS clipboard through the wrapper (WKWebView's own clipboard API is unreliable here). */
export function readNativeClipboard(): Promise<string> {
  const id = ++clipboardSeq
  return new Promise((resolve) => {
    clipboardWaiters.set(id, resolve)
    if (!send("tad", { op: "readClipboard", id })) {
      clipboardWaiters.delete(id)
      resolve("")
    }
    setTimeout(() => {
      if (clipboardWaiters.delete(id)) resolve("")
    }, 15000)
  })
}

/** Native → JS: { type: "clipboard", id, text } (see WebViewCoordinator.swift). */
export function onNativeClipboard(m: { id: number; text: string }) {
  const done = clipboardWaiters.get(m.id)
  clipboardWaiters.delete(m.id)
  done?.(m.text ?? "")
}
