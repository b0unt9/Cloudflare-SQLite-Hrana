import { env } from "cloudflare:workers";
import { type HranaJwtClaims, signHranaJwt } from "../../src/worker/auth/hrana-jwt";
import type { HranaDurableObject } from "../../src/worker/durable-object/hrana-durable-object";
import type { Env } from "../../src/worker/env";
import { send, upgradeHeaders } from "./requests";

export type HranaStub = DurableObjectStub<HranaDurableObject>;

/** Creates a database and one token in D1, and returns the signed token. */
export async function createToken(
  databaseUuid: string,
  options: { jti?: string; rw?: boolean; exp?: number } = {},
): Promise<string> {
  const { jti = crypto.randomUUID(), rw = true, exp } = options;
  await env.METADATA_DB.batch([
    env.METADATA_DB.prepare(
      "INSERT OR IGNORE INTO databases (uuid, name, created_at, updated_at) VALUES (?1, ?1, 1, 1)",
    ).bind(databaseUuid),
    env.METADATA_DB.prepare(
      "INSERT INTO api_tokens (jti, database_uuid, name, rw, created_at) VALUES (?, ?, 'key', ?, 1)",
    ).bind(jti, databaseUuid, rw ? 1 : 0),
  ]);
  const claims: HranaJwtClaims = { jti, db_uuid: databaseUuid, rw, iat: 1 };
  return signHranaJwt(exp === undefined ? claims : { ...claims, exp }, env.JWT_SECRET);
}

/** A WebSocket client that records everything it receives. */
export class TestClient {
  readonly #messages: unknown[] = [];
  readonly #waiting: ((message: unknown) => void)[] = [];
  /** Resolves with the close code and reason that the server sent. */
  readonly closed: Promise<{ code: number; reason: string }>;
  #requestId = 0;

  private constructor(readonly socket: WebSocket) {
    socket.addEventListener("message", ({ data }) => {
      const message = typeof data === "string" ? JSON.parse(data) : data;
      const resolve = this.#waiting.shift();
      if (resolve) resolve(message);
      else this.#messages.push(message);
    });
    this.closed = new Promise((resolve) => {
      socket.addEventListener("close", ({ code, reason }) => resolve({ code, reason }));
    });
    // The default is `blob`, whose contents can only be read asynchronously.
    socket.binaryType = "arraybuffer";
    socket.accept();
  }

  /** Opens a connection through the router, which authenticates the token in the URL. */
  static async connect(
    token: string,
    { protocol = "hrana3", bindings }: { protocol?: string; bindings?: Env } = {},
  ): Promise<TestClient> {
    const response = await send(`/${token}`, { headers: upgradeHeaders(protocol) }, bindings);
    if (!response.webSocket) throw new Error(`Handshake failed with status ${response.status}`);
    return new TestClient(response.webSocket);
  }

  /** Returns the next message from the server. */
  receive(): Promise<unknown> {
    const message = this.#messages.shift();
    if (message !== undefined) return Promise.resolve(message);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The server sent no message")), 5_000);
      this.#waiting.push((received) => {
        clearTimeout(timer);
        resolve(received);
      });
    });
  }

  send(message: object): void {
    this.socket.send(JSON.stringify(message));
  }

  async hello(jwt: string | null): Promise<unknown> {
    this.send({ type: "hello", jwt });
    return this.receive();
  }

  /** Sends a request and returns the response message. */
  async request(request: object): Promise<unknown> {
    this.send({ type: "request", request_id: ++this.#requestId, request });
    return this.receive();
  }

  execute(sql: string): Promise<unknown> {
    return this.request({ type: "execute", stream_id: 0, stmt: { sql } });
  }
}
