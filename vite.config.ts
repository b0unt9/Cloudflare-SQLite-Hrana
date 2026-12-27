import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * Serves the dashboard at `/dashboard`, like the asset router does in production.
 *
 * Vite itself only responds to paths below its base, which must end with a slash.
 */
const serveBaseWithoutSlash: Plugin = {
  name: "serve-base-without-slash",
  configureServer({ middlewares }) {
    middlewares.use((request, _response, next) => {
      request.url = request.url?.replace(/^\/dashboard(?=$|\?)/, () => "/dashboard/");
      next();
    });
  },
};

export default defineConfig({
  // Must match `assets.base_path` in wrangler.jsonc.
  base: "/dashboard/",
  plugins: [react(), tailwindcss(), serveBaseWithoutSlash],
  resolve: {
    alias: { "@": resolve(import.meta.dirname, "src/web") },
  },
  server: {
    // `pnpm dev:web` serves the dashboard with hot reloading next to a running `pnpm dev`.
    proxy: { "/dashboard/graphql": { target: "http://localhost:8787", changeOrigin: true } },
  },
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
  },
});
