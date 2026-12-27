import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const harness = createTestHarness({
  workers: [
    {
      configPath: "./wrangler.jsonc",
      vars: { ENVIRONMENT: "development", ACCESS_DEV_BYPASS: "true" },
      secrets: { JWT_SECRET: "same-origin-secret-that-is-at-least-32-bytes" },
    },
  ],
});
let origin: string;

beforeAll(async () => {
  const { url } = await harness.listen();
  origin = `http://localhost:${url.port}`;
  await harness.getWorker().applyD1Migrations("METADATA_DB");
});

afterAll(async () => {
  await harness.close();
});

async function graphql(query: string, input: object) {
  const response = await fetch(`${origin}/dashboard/graphql`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables: { input } }),
  });
  const { data, errors } = (await response.json()) as {
    data: Record<string, Record<string, string>>;
    errors?: unknown;
  };
  expect(errors).toBeUndefined();
  return data;
}

describe("dashboard, management API and databases on one origin", () => {
  it("creates a database and token that official clients can use at once", async () => {
    const { createDatabase } = await graphql(
      "mutation ($input: CreateDatabaseInput!) { createDatabase(input: $input) { uuid } }",
      { name: "가게 🌍" },
    );
    const databaseUuid = createDatabase?.uuid;
    const { createApiToken } = await graphql(
      "mutation ($input: CreateApiTokenInput!) { createApiToken(input: $input) { jwt } }",
      { databaseUuid, name: "app", rw: true },
    );
    const authToken = createApiToken?.jwt ?? "";

    const http = createClient({ url: origin, authToken });
    await http.execute("CREATE TABLE t AS SELECT 'é' AS name");
    const webSocket = createClient({ url: `${origin.replace("http", "ws")}/${authToken}` });
    expect((await webSocket.execute("SELECT name FROM t")).rows[0]?.name).toBe("é");
    http.close();
    webSocket.close();

    // Reloading a page inside the dashboard must return the SPA rather than a Worker response.
    for (const page of [`databases/${databaseUuid}`, `databases/${databaseUuid}/pitr`, "tokens"]) {
      const response = await fetch(`${origin}/dashboard/${page}`, {
        headers: { "Sec-Fetch-Mode": "navigate" },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toContain("text/html");
      expect(response.headers.has("X-Content-Type-Options")).toBe(false);
    }
    expect((await fetch(`${origin}/v3-protobuf`)).status).toBe(200);
  });
});
