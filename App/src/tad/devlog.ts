/**
 * Dev-only log: lines go to the browser console and, when the page comes from the Vite dev
 * server, to that server's terminal (vite.config.js `/__tad/log`), so what happens on the
 * iPad can be read on the Mac. Nothing is sent in a production build.
 */
const t0 = performance.now()

export function devLog(...parts: unknown[]): void {
  const line = `${((performance.now() - t0) / 1000).toFixed(2)}s ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}`
  console.log("[tad]", line)
  if (!import.meta.env.DEV) return
  try {
    void fetch("/__tad/log", { method: "POST", body: line.slice(0, 2000), keepalive: true }).catch(() => {})
  } catch {}
}
