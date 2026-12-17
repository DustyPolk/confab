import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In the development Compose stack, Vite proxies API and WebSocket traffic to
// the workerd service. When Vite runs on the host, workerd listens on loopback.
//
// The proxy keys are anchored regexes (`/api` or `/api/...`, `/ws` or `/ws/...`)
// rather than plain `/api`/`/ws` prefixes: the SPA's own `src/web/api.ts` module
// is served by Vite at `/api.ts` in dev, and a prefix match would forward that
// module request (and any other `/api.*` Vite module) to workerd as a 404 JSON
// response, leaving the browser with a blank page. Production builds are
// unaffected because the module graph is bundled into hashed assets.
const workerdUrl = process.env.WORKERD_URL ?? "http://127.0.0.1:8787";

export default defineConfig({
  root: "src/web",
  publicDir: "public",
  plugins: [react()],
  build: {
    outDir: "../../dist/web",
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    proxy: {
      "^/api(?:/|$)": {
        target: workerdUrl,
        changeOrigin: false,
      },
      "^/ws(?:/|$)": {
        target: workerdUrl,
        changeOrigin: false,
        ws: true,
      },
    },
  },
});
