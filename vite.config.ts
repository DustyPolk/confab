import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In the development Compose stack, Vite proxies API and WebSocket traffic to
// the workerd service. When Vite runs on the host, workerd listens on loopback.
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
      "/api": {
        target: workerdUrl,
        changeOrigin: false,
      },
      "/ws": {
        target: workerdUrl,
        changeOrigin: false,
        ws: true,
      },
    },
  },
});
