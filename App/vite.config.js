import { defineConfig } from "vite"

export default defineConfig({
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
