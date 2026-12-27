import { createReadStream, existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

import { COLOR_THEMES, manifestPath, THEME_PREFERENCES, type PaletteId } from "./src/web/color-themes.ts";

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

/** Makes a copy of the web app manifest for each look (see `manifestPath`), with its background from the styles. */
function themeManifests(): Plugin {
  const read = (file: string): string => readFileSync(path.join(repoRoot, "src/web", file), "utf8");

  function background(palette: PaletteId, mode: "light" | "dark"): string {
    const css = read(palette === null ? "styles/tokens.css" : "styles/themes.css");
    const selector =
      palette !== null
        ? `[data-palette="${palette}"][data-theme="${mode}"] {`
        : mode === "dark"
          ? '[data-theme="dark"] {'
          : ":root,\n.theme-swatch {";
    const start = css.indexOf(selector);
    const color = /^ {2}--bg: (#[0-9a-f]{6});$/m.exec(css.slice(start, css.indexOf("\n}", start)))?.[1];
    if (start === -1 || color === undefined) {
      throw new Error(`No --bg for ${palette ?? "confab"} ${mode}. Update this plugin.`);
    }
    return color;
  }

  function manifests(): Map<string, string> {
    const shared = JSON.parse(read("public/manifest.webmanifest")) as object;
    return new Map(
      COLOR_THEMES.flatMap(({ id }) =>
        THEME_PREFERENCES.map((preference) => {
          const [light, dark] = preference === "system" ? (["light", "dark"] as const) : [preference, preference];
          const colors = {
            background_color: background(id, light),
            color_scheme_dark: { background_color: background(id, dark) },
          };
          return [manifestPath(id, preference), JSON.stringify({ ...shared, ...colors })];
        }),
      ),
    );
  }

  return {
    name: "confab-theme-manifests",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const manifest = request.url?.startsWith("/manifests/") ? manifests().get(request.url) : undefined;
        if (manifest === undefined) {
          next();
          return;
        }
        response.setHeader("content-type", "application/manifest+json");
        response.end(manifest);
      });
    },
    generateBundle() {
      for (const [address, source] of manifests()) {
        this.emitFile({ type: "asset", fileName: address.slice(1), source });
      }
    },
  };
}

export default defineConfig({
  root: "src/web",
  publicDir: "public",
  plugins: [react(), excalidrawFonts(), themeManifests()],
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
