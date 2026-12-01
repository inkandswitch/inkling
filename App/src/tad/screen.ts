/**
 * The screen, for Inkling: pixels come from rasterizing Inkling's own <svg> (there is
 * no tab capture in a WKWebView, and Inkling draws everything into one SVG anyway).
 *
 * Inkling's look lives in style.css (CSS variables keyed off attributes on <html>:
 * theme, meta-mode), which a detached SVG image can't see. So each capture clones the
 * SVG and copies the computed paint properties of every element onto the clone.
 *
 * Rasterizing is async (it goes through an <img>), so `refresh()` renders into a cached
 * canvas and `draw()` paints that cache synchronously — which is what snapshot.ts,
 * settle() and the overlay's bubble placement want.
 *
 * Coordinates: "screen px" are viewport CSS px, which are also Inkling's coordinates.
 */

const PAINT_PROPS = [
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-opacity",
  "stroke-width",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "visibility",
  "display",
  "font-family",
  "font-size",
  "font-weight",
  "transform",
  "transform-origin",
  "transform-box",
  "paint-order",
] as const

export class Screen {
  private cache: HTMLCanvasElement | null = null
  private rendering: Promise<void> | null = null
  /** performance.now() of the last finished refresh */
  renderedAt = 0

  constructor(private readonly svg: SVGSVGElement) {}

  get width(): number {
    return Math.max(1, window.innerWidth)
  }
  get height(): number {
    return Math.max(1, window.innerHeight)
  }

  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return { left: 0, top: 0, width: this.width, height: this.height }
  }

  /** Always "live": we can always rasterize. Kept for the shared code's sake. */
  isLive(): boolean {
    return true
  }

  /** The background color Inkling paints behind the SVG. */
  private background(): string {
    const bg = getComputedStyle(document.body).backgroundColor
    return bg && bg !== "rgba(0, 0, 0, 0)" ? bg : getComputedStyle(document.documentElement).backgroundColor || "#fff"
  }

  /** A self-contained copy of Inkling's SVG with its computed styles inlined. */
  serialize(): string {
    // Inkling fades colors over ~1.4s (e.g. when meta mode toggles); a capture mid-fade
    // would show things half-there. Turning transitions off for the read jumps them to
    // their final values (on screen too, which only matters mid-fade).
    const noFade = document.createElement("style")
    noFade.textContent = "svg, svg * { transition: none !important; }"
    document.head.appendChild(noFade)
    try {
      return this.serializeNow()
    } finally {
      noFade.remove()
    }
  }

  private serializeNow(): string {
    const src = this.svg
    const clone = src.cloneNode(true) as SVGSVGElement
    const srcEls = src.querySelectorAll("*")
    const dstEls = clone.querySelectorAll("*")
    for (let i = 0; i < srcEls.length; i++) {
      const s = srcEls[i] as SVGElement
      const d = dstEls[i] as SVGElement
      const cs = getComputedStyle(s)
      if (cs.display === "none") {
        d.setAttribute("style", "display:none")
        continue
      }
      let style = ""
      for (const p of PAINT_PROPS) {
        const v = cs.getPropertyValue(p)
        if (v && v !== "normal" && !(p === "transform" && v === "none")) style += `${p}:${v};`
      }
      d.setAttribute("style", style)
    }
    const w = this.width
    const h = this.height
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
    clone.setAttribute("width", String(w))
    clone.setAttribute("height", String(h))
    clone.setAttribute("viewBox", `0 0 ${w} ${h}`)
    clone.setAttribute("style", `background:${this.background()}`)
    return new XMLSerializer().serializeToString(clone)
  }

  /** Re-rasterizes the SVG into the cache. Concurrent calls share one render. */
  refresh(): Promise<void> {
    if (this.rendering) return this.rendering
    this.rendering = (async () => {
      try {
        const text = this.serialize()
        const url = URL.createObjectURL(new Blob([text], { type: "image/svg+xml" }))
        try {
          const img = new Image()
          img.decoding = "sync"
          await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve()
            img.onerror = () => reject(new Error("SVG rasterization failed"))
            img.src = url
          })
          const dpr = Math.min(2, window.devicePixelRatio || 1)
          const c = document.createElement("canvas")
          c.width = Math.round(this.width * dpr)
          c.height = Math.round(this.height * dpr)
          const ctx = c.getContext("2d")!
          ctx.fillStyle = this.background()
          ctx.fillRect(0, 0, c.width, c.height)
          ctx.drawImage(img, 0, 0, c.width, c.height)
          this.cache = c
          this.renderedAt = performance.now()
        } finally {
          URL.revokeObjectURL(url)
        }
      } catch (err) {
        console.warn("Talk & Draw: screen refresh failed", err)
      } finally {
        this.rendering = null
      }
    })()
    return this.rendering
  }

  /** Paints the last rasterized frame into `ctx` over (0, 0, w, h). */
  draw(ctx: CanvasRenderingContext2D, w = this.width, h = this.height): void {
    if (this.cache) {
      ctx.drawImage(this.cache, 0, 0, this.cache.width, this.cache.height, 0, 0, w, h)
      return
    }
    ctx.save()
    ctx.fillStyle = this.background()
    ctx.fillRect(0, 0, w, h)
    ctx.restore()
  }

  dispose(): void {
    this.cache = null
  }
}
