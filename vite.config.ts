import { createReadStream, existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// In the development Compose stack, Vite proxies API and WebSocket traffic to
// the workerd service. When Vite runs on the host, workerd listens on loopback.
//
// The proxy keys are anchored regexes (`/api` or `/api/...`, `/ws`, `/ws?...` or `/ws/...`)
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

/**
 * Serves Excalidraw's own font files from this app instead of the public CDN
 * that the package falls back to, which the Content-Security-Policy blocks and a
 * self-hosted workspace should not depend on.
 */
function excalidrawFonts(): Plugin {
  const entry = createRequire(import.meta.url).resolve("@excalidraw/excalidraw");
  // The entry is dist/prod/index.js or dist/dev/index.js; both hold the fonts.
  const packageDir = path.resolve(path.dirname(entry), "../..");
  const { version } = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as {
    version: string;
  };
  const source = path.join(packageDir, "dist/prod/fonts");
  // Assets are cached for good, so the path has to change with the package.
  const base = `/assets/excalidraw-${version}/`;
  // The package lists the CDN as a second source for every font.
  const cdn = /`https:\/\/esm\.sh\/.*?\/dist\/prod\/`/g;
  let cdnRemoved = false;
  return {
    name: "confab-excalidraw-fonts",
    config: () => ({ define: { __EXCALIDRAW_ASSET_PATH__: JSON.stringify(base) } }),
    transform(code, id) {
      if (!id.includes("@excalidraw/excalidraw") || code.search(cdn) === -1) {
        return null;
      }
      cdnRemoved = true;
      return {
        code: code.replace(cdn, `new URL(${JSON.stringify(base)}, window.location.origin).href`),
        map: null,
      };
    },
    configureServer(server) {
      server.middlewares.use(`${base}fonts`, (request, response, next) => {
        const file = path.join(source, path.normalize(decodeURIComponent(request.url ?? "/")));
        if (!file.startsWith(source + path.sep) || !file.endsWith(".woff2") || !existsSync(file)) {
          next();
          return;
        }
        response.setHeader("content-type", "font/woff2");
        createReadStream(file).pipe(response);
      });
    },
    generateBundle() {
      if (!cdnRemoved) {
        this.error("Excalidraw changed how it names its font CDN. Update this plugin.");
      }
      for (const file of readdirSync(source, { recursive: true, encoding: "utf8" })) {
        if (file.endsWith(".woff2")) {
          this.emitFile({
            type: "asset",
            fileName: `${base.slice(1)}fonts/${file.split(path.sep).join("/")}`,
            source: readFileSync(path.join(source, file)),
          });
        }
      }
    },
  };
}

export default defineConfig({
  root: "src/web",
  publicDir: "public",
  plugins: [react(), excalidrawFonts()],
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
      "^/ws(?:[/?]|$)": {
        target: workerdUrl,
        changeOrigin: false,
        ws: true,
      },
    },
  },
});
