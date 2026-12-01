import { defineConfig, loadEnv } from "vite"

/**
 * Talk & Draw's keys from this Mac: put ANTHROPIC_API_KEY (and optionally ELEVENLABS_API_KEY)
 * in App/.env.local, and a browser on THIS Mac gets them automatically. They are served only
 * to requests from localhost — never to other devices on the network, and never bundled into
 * a build. (The iPad keeps its keys in its Keychain; see src/tad/keys.ts.)
 */
function talkAndDrawKeys() {
  return {
    name: "talk-and-draw-keys",
    configureServer(server) {
      // Dev-only log lines from the page (src/tad/devlog.ts), e.g. from the iPad, printed here.
      server.middlewares.use("/__tad/log", (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405
          res.end()
          return
        }
        let body = ""
        req.on("data", (c) => {
          if (body.length < 4000) body += c
        })
        req.on("end", () => {
          const from = (req.socket.remoteAddress ?? "").replace("::ffff:", "")
          console.log(`[tad ${from}] ${body.slice(0, 2000).replace(/[\r\n]+/g, " ")}`)
          res.statusCode = 204
          res.end()
        })
      })
      server.middlewares.use("/__tad/keys", (req, res) => {
        const ip = req.socket.remoteAddress ?? ""
        const local = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1"
        if (!local) {
          res.statusCode = 403
          res.end()
          return
        }
        const env = loadEnv(server.config.mode, server.config.envDir ?? process.cwd(), "")
        res.setHeader("content-type", "application/json")
        res.setHeader("cache-control", "no-store")
        res.end(JSON.stringify({ anthropic: env.ANTHROPIC_API_KEY || undefined, elevenlabs: env.ELEVENLABS_API_KEY || undefined }))
      })
    }
  }
}

export default defineConfig({
  plugins: [talkAndDrawKeys()],
  server: {
    host: true,
    // The iPad wrapper loads the dev server as http://<your-mac>.local:5173
    allowedHosts: [".local"]
  },
  build: {
    minify: false,
    cssMinify: false,
    target: "esnext"
  }
})
