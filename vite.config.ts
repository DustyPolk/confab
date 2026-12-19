import path from "node:path";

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

// The dev server binds loopback unless VITE_HOST opts in (compose.dev.yaml sets
// 0.0.0.0 inside the container, which publishes only 127.0.0.1:5173). Vite's
// `root` is src/web, but the workspace root is the repo, so by default `/@fs/`
// could read `.data/` (the dev SQLite database) and `env/*.env` for anyone who
// can reach the port. `allow` limits serving to source and dependencies, and
// `deny` (which replaces Vite's defaults, so they are restated) blocks secrets
// even inside an allowed directory.
const repoRoot = path.resolve(import.meta.dirname);
const host = process.env.VITE_HOST ?? "127.0.0.1";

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
    host,
    port: 5173,
    strictPort: true,
    fs: {
      strict: true,
      allow: [path.join(repoRoot, "src"), path.join(repoRoot, "node_modules")],
      deny: [
        ".env",
        ".env.*",
        "*.{crt,pem}",
        "**/.git/**",
        "**/.data/**",
        "**/env/**",
        "**/.audit/**",
        "**/.claude/**",
      ],
    },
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
