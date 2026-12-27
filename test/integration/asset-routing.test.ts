import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const server = createTestHarness({ workers: [{ configPath: "./wrangler.jsonc" }] });

beforeAll(async () => {
  await server.listen();
});

afterAll(async () => {
  await server.close();
});

describe("static asset subpath routing", () => {
  describe.each([
    "/dashboard",
    "/dashboard/",
    "/dashboard?theme=dark",
    "/dashboard/tokens",
    "/dashboard/docs",
    "/dashboard/databases/some-id/pitr",
  ])("%s", (path) => {
    it.each<[string, Record<string, string>]>([
      ["browsers", { "Sec-Fetch-Mode": "navigate" }],
      ["other clients", {}],
    ])("serves the SPA to %s without a redirect", async (_label, headers) => {
      const response = await server.fetch(path, { headers, redirect: "manual" });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toContain("text/html");
      // The Worker would add this header, so its absence proves that it was not invoked.
      expect(response.headers.has("X-Content-Type-Options")).toBe(false);
      expect(await response.text()).toContain('<div id="root"></div>');
    });
  });

  it("redirects the root to the dashboard", async () => {
    for (const method of ["GET", "HEAD"]) {
      const response = await server.fetch("/", { method, redirect: "manual" });
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("/dashboard");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
    const response = await server.fetch("/");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<div id="root"></div>');
  });

  it("serves the built JavaScript bundle under the base path", async () => {
    const html = await (await server.fetch("/dashboard/")).text();
    const scriptPath = /src="(\/dashboard\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    if (scriptPath === undefined) {
      throw new Error("The SPA entry HTML references no script under /dashboard/assets/");
    }
    const response = await server.fetch(scriptPath);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("javascript");
  });

  it("invokes the Worker for protocol version checks", async () => {
    const response = await server.fetch("/v3-protobuf");
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it.each([
    ["POST", "/dashboard/graphql"],
    ["GET", "/dashboard/graphql"],
    ["POST", "/"],
    ["GET", "/a.b.c"],
    ["GET", "/00000000-0000-4000-8000-000000000000"],
  ])("invokes the Worker for %s %s", async (method, path) => {
    const response = await server.fetch(path, {
      method,
      headers: { "Sec-Fetch-Mode": "navigate" },
    });
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});
