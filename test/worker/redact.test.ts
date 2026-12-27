import { describe, expect, it } from "vitest";
import { signHranaJwt } from "../../src/worker/auth/hrana-jwt";
import { HranaError } from "../../src/worker/errors";
import { errorResponse } from "../../src/worker/http";
import { describeError, redactTokens } from "../../src/worker/redact";

const TOKEN = await signHranaJwt(
  { jti: "t", db_uuid: crypto.randomUUID(), rw: true, iat: 1 },
  "x".repeat(32),
);

describe("redactTokens", () => {
  it.each([
    [`/${TOKEN}`, "/<REDACTED_TOKEN>"],
    [
      `GET wss://db.example.com/${TOKEN}?a=1 failed`,
      "GET wss://db.example.com/<REDACTED_TOKEN>?a=1 failed",
    ],
    [`https://db.example.com//${TOKEN}`, "https://db.example.com//<REDACTED_TOKEN>"],
    [`/${TOKEN} and /${TOKEN}`, "/<REDACTED_TOKEN> and /<REDACTED_TOKEN>"],
    ["/a.b-c.d_e", "/<REDACTED_TOKEN>"],
    [`Bearer ${TOKEN}`, "Bearer <REDACTED_TOKEN>"],
  ])("redacts %s", (text, expected) => {
    expect(redactTokens(text)).toBe(expected);
  });

  it.each([
    "https://db.example.com/v3/pipeline",
    "https://db.example.com",
    'near "main.t.a": syntax error',
    "/00000000-0000-4000-8000-000000000000",
  ])("does not change %s", (text) => {
    expect(redactTokens(text)).toBe(text);
  });
});

describe("describeError", () => {
  it("redacts the message, the stack trace and the cause", () => {
    const cause = new Error(`cause /${TOKEN}`);
    const text = describeError(new Error(`message /${TOKEN}`, { cause }));
    expect(text).toContain("message /<REDACTED_TOKEN>");
    expect(text).toContain("Caused by: Error: cause /<REDACTED_TOKEN>");
    expect(text).toMatch(/\n\s+at /);
    expect(text).not.toContain(TOKEN);
  });

  it("accepts values that are not errors", () => {
    expect(describeError(`/${TOKEN}`)).toBe("/<REDACTED_TOKEN>");
    expect(describeError(undefined)).toBe("undefined");
  });
});

describe("errorResponse", () => {
  it("redacts the message that is sent to the client", async () => {
    const response = errorResponse(new HranaError("NOT_FOUND", `Unknown path /${TOKEN}`));
    expect(await response.json()).toEqual({
      code: "NOT_FOUND",
      message: "Unknown path /<REDACTED_TOKEN>",
    });
  });
});
