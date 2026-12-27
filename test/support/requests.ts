import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { Env } from "../../src/worker/env";
import { handleRequest } from "../../src/worker/router";

export const ORIGIN = "https://db.example.com";

/** Sends a request to the router. */
export const send = (path: string, init?: RequestInit, bindings: Env = env) =>
  handleRequest(new Request(`${ORIGIN}${path}`, init), bindings, createExecutionContext());

/** Headers of a WebSocket handshake. */
export const upgradeHeaders = (protocol = "hrana3") => ({
  Upgrade: "websocket",
  "Sec-WebSocket-Protocol": protocol,
});

/**
 * Creates bindings that fail on any use, to prove that a request does not cause further operations.
 *
 * @param allowed - Bindings and variables that the request may use.
 */
export function onlyBindings(allowed: Partial<Env> = {}): Env {
  return new Proxy(allowed as Env, {
    get(target, name) {
      if (name in target) return Reflect.get(target, name);
      throw new Error(`Unexpected use of the binding ${String(name)}`);
    },
  });
}

/** Asserts that a response reports an error in the form that Hrana clients understand. */
export async function expectError(response: Response, status: number, code: string) {
  const body = await response.json();
  expect(body).toEqual({ code, message: expect.any(String) });
  expect(response.status).toBe(status);
  expect(response.headers.get("Content-Type")).toBe("application/json");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
}
