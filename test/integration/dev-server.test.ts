import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let server: ViteDevServer;
let origin: string;

beforeAll(async () => {
  server = await createServer({
    configFile: "vite.config.ts",
    logLevel: "silent",
    // The test only requests the HTML, so there is no need to bundle the dependencies.
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: "127.0.0.1", port: 0, watch: null },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (address === null || typeof address !== "object") throw new Error("The server has no port");
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await server.close();
});

describe("Vite development server", () => {
  it.each([
    "/dashboard",
    "/dashboard/",
    "/dashboard?theme=dark",
    "/dashboard/tokens",
    "/dashboard/docs",
  ])("serves the SPA at %s without a redirect", async (path) => {
    const headers = { Accept: "text/html" };
    const response = await fetch(`${origin}${path}`, { headers, redirect: "manual" });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<div id="root"></div>');
  });

  it("does not serve the SPA at similar paths", async () => {
    expect((await fetch(`${origin}/dashboards`)).status).toBe(404);
  });
});
