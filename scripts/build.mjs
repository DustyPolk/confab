// Production-style build: the SPA goes to dist/web and the Worker is
// prebundled into a single ES module at dist/worker/index.js. The runtime
// workerd config (wrangler.jsonc) runs with `no_bundle: true` and serves both.
import { build as esbuild } from "esbuild";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as viteBuild } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");

await rm(dist, { recursive: true, force: true });

await viteBuild({ configFile: path.join(root, "vite.config.ts") });

await esbuild({
  absWorkingDir: root,
  entryPoints: ["src/worker/index.ts"],
  outfile: "dist/worker/index.js",
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  external: ["cloudflare:workers", "cloudflare:sockets"],
  legalComments: "none",
  logLevel: "warning",
});

console.log("Built dist/web (SPA) and dist/worker/index.js (Worker)");
