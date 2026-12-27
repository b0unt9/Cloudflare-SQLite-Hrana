import { Buffer } from "node:buffer";
import { authenticateHranaToken, type HranaAuth } from "../auth/hrana-auth";
import { ByteBudget, estimateEntryBytes } from "../engine/byte-budget";
import type { CursorRegistry } from "../engine/cursor-registry";
import type { ExecutionContext } from "../engine/prepared-statement";
import type { SqlEngine, SqlStore } from "../engine/sql-engine";
import type { Env } from "../env";
import { HranaError, toErrorInfo } from "../errors";
import { getCodec, type HranaCodec, negotiateProtocol } from "../hrana/codec";
import type {
  ClientMessage,
  CursorEntry,
  HranaProtocol,
  ServerMessage,
  WebSocketRequest,
  WebSocketResponse,
} from "../hrana/protocol";
import { MAX_REQUEST_BYTES } from "../http";
import { hashToken, type WebSocketSession } from "../websocket-handshake";
import { assertStoredSqlFits, measureStoredSql } from "./stored-sql";
import type { TokenChanges } from "./token-changes";

/** WebSocket close codes used by the server (RFC 6455, section 7.4). */
export const CloseCode = {
  /** The client violated the Hrana protocol. */
  PROTOCOL_ERROR: 1002,
  /** The client is not, or no longer, authenticated. */
  POLICY_VIOLATION: 1008,
  /** The message exceeds the size limit. */
  MESSAGE_TOO_BIG: 1009,
  /** The Durable Object is about to restart, and the client may reconnect. */
  SERVICE_RESTART: 1012,
} as const;

/**
 * State of a connection that survives hibernation. Limited to 2 KB.
 *
 * `auth` belongs to the token in the URL until the client authenticates again with another one.
 */
interface Attachment extends WebSocketSession {
  readonly connectionId: string;
  readonly protocol: HranaProtocol;
  /** Whether the client has sent a valid `hello` message, which must precede all requests. */
  readonly hasGreeted: boolean;
  /** Total size of the SQL texts that the client has stored. */
  readonly storedSqlBytes: number;
}

/** Prefix of the storage keys that hold SQL texts of connections. */
const STORED_SQL_PREFIX = "ws_sql:";
/** Leaves room for the key within the 2 MB limit of a storage entry. */
const MAX_STORED_SQL_BYTES = 2_000_000;
/**
 * Maximum size of the first message of a client, which can only be `hello`.
 *
 * Parsing a large message can take up more memory than the Durable Object has, which would disconnect
 * all of its clients.
 */
const MAX_HELLO_BYTES = 16 * 1024;
/** Approximate size at which a `fetch_cursor` response ends early. */
const FETCH_BYTES = 1024 * 1024;

function readAttachment(ws: WebSocket): Attachment {
  return ws.deserializeAttachment() as Attachment;
}

/** Serves Hrana over WebSocket with the hibernation API. */
export class WebSocketSessions {
  /**
   * Messages in progress by connection ID.
   *
   * Only `hello` messages are asynchronous. The client may send requests without waiting for the
   * response, and these must not overtake the authentication.
   */
  readonly #pending = new Map<string, Promise<void>>();

  /**
   * Connects the sessions to the state that they share with HTTP requests.
   *
   * @param ctx - Durable Object state that holds the hibernating sockets and stored SQL texts.
   * @param env - Bindings used to verify tokens in `hello` messages.
   * @param engine - Engine that executes the requests.
   * @param cursors - Registry shared with HTTP cursors.
   * @param tokenChanges - Recent revocations and expiry reductions.
   */
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly engine: SqlEngine,
    private readonly cursors: CursorRegistry,
    private readonly tokenChanges: TokenChanges,
  ) {}

  /**
   * Accepts a WebSocket handshake.
   *
   * @param request - Upgrade request.
   * @param session - Result of the authentication of its token.
   * @returns The `101` response, or an error if the client offers no supported subprotocol.
   */
  accept(request: Request, { auth, tokenHash }: WebSocketSession): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const protocol = negotiateProtocol(request.headers.get("Sec-WebSocket-Protocol"));
    if (protocol === null) {
      return new Response("Expected the subprotocol hrana2, hrana3 or hrana3-protobuf", {
        status: 400,
      });
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const attachment: Attachment = {
      connectionId: crypto.randomUUID(),
      protocol,
      auth,
      tokenHash,
      hasGreeted: false,
      storedSqlBytes: 0,
    };
    server.serializeAttachment(attachment);
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": protocol },
    });
  }

  /**
   * Handles a message after all earlier messages of the same connection.
   *
   * @param ws - Server side of the connection.
   * @param data - Text frame for JSON or binary frame for Protobuf.
   */
  async handleMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const { connectionId } = readAttachment(ws);
    const previous = this.#pending.get(connectionId);
    const current =
      previous === undefined
        ? this.#dispatch(ws, data)
        : previous.then(() => this.#dispatch(ws, data));
    if (current === undefined) return;
    // An unexpected failure must not prevent later messages from being handled.
    const settled = current.catch(() => {});
    this.#pending.set(connectionId, settled);
    try {
      await current;
    } finally {
      if (this.#pending.get(connectionId) === settled) this.#pending.delete(connectionId);
    }
  }

  /** Handles a message synchronously, or returns a promise if it is a `hello` message. */
  #dispatch(ws: WebSocket, data: string | ArrayBuffer): Promise<void> | undefined {
    // Messages that arrive after the server closed the connection must be ignored.
    if (ws.readyState !== WebSocket.OPEN) return;
    const attachment = readAttachment(ws);
    const codec = getCodec(attachment.protocol);
    const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
    const limit = attachment.hasGreeted ? MAX_REQUEST_BYTES : MAX_HELLO_BYTES;
    if (size > limit) {
      const reason = `The message exceeds the limit of ${limit} bytes`;
      this.close(ws, CloseCode.MESSAGE_TOO_BIG, reason);
      return;
    }
    let message: ClientMessage;
    try {
      message = codec.decodeClientMessage(data);
    } catch (error) {
      this.close(ws, CloseCode.PROTOCOL_ERROR, toErrorInfo(error).message);
      return;
    }
    if (message.type === "hello") return this.#authenticate(ws, codec, message.jwt);

    const { requestId, request } = message;
    if (!attachment.hasGreeted) {
      this.close(ws, CloseCode.POLICY_VIOLATION, "Expected a hello message");
      return;
    }
    let reply: ServerMessage;
    try {
      // The connection stays open after the token has expired. Clients send several requests at
      // once, and closing it would hide the reason from all but the first. They may also
      // authenticate again.
      const auth = this.tokenChanges.apply(attachment.auth);
      const response = this.#handleRequest(ws, auth, codec, request);
      reply = { type: "response_ok", requestId, response };
    } catch (error) {
      reply = { type: "response_error", requestId, error: toErrorInfo(error) };
    }
    this.#send(ws, codec, reply);
  }

  #send(ws: WebSocket, codec: HranaCodec, message: ServerMessage): void {
    ws.send(codec.encodeServerMessage(message));
  }

  /**
   * Handles a `hello` message, which may replace the token of the connection. A failure always closes
   * the connection.
   *
   * The edge Worker has just checked the token in the URL, so the first message does not cause
   * another D1 query if it contains the same token or none. Any other token is fully verified. A
   * later message without a token leaves the access as it is.
   */
  async #authenticate(ws: WebSocket, codec: HranaCodec, jwt: string | null): Promise<void> {
    try {
      const { hasGreeted, tokenHash, auth: current } = readAttachment(ws);
      const isKnown = jwt === null || (!hasGreeted && (await hashToken(jwt)) === tokenHash);
      const granted = isKnown
        ? current
        : await authenticateHranaToken(this.env, jwt, current.databaseUuid);
      // The connection may have been closed, or the token revoked, in the meantime.
      if (ws.readyState !== WebSocket.OPEN) return;
      const auth = this.tokenChanges.apply(granted);
      const attachment: Attachment = { ...readAttachment(ws), auth, hasGreeted: true };
      ws.serializeAttachment(attachment);
      this.#send(ws, codec, { type: "hello_ok" });
    } catch (error) {
      if (ws.readyState !== WebSocket.OPEN) return;
      const info = toErrorInfo(error);
      this.#send(ws, codec, { type: "hello_error", error: info });
      this.close(ws, CloseCode.POLICY_VIOLATION, info.message);
    }
  }

  /**
   * Handles a request of an authenticated client.
   *
   * Streams have no state of their own, because transactions cannot span requests. Requests are
   * therefore accepted on any stream, even if it was opened before the Durable Object hibernated.
   */
  #handleRequest(
    ws: WebSocket,
    { rw }: HranaAuth,
    { supportsInfinity }: HranaCodec,
    request: WebSocketRequest,
  ): WebSocketResponse {
    const { connectionId } = readAttachment(ws);
    const store = this.#getSqlStore(ws);
    const cursorKey = (cursorId: number) => `ws:${connectionId}:${cursorId}`;
    switch (request.type) {
      case "open_stream":
      case "close_stream":
        // The protocol requires clients to close the cursors of a stream themselves.
        return { type: request.type };
      case "open_cursor": {
        const context: ExecutionContext = {
          // The steps of a cursor run while the client fetches it. By then, the client may have
          // authenticated again with a token that has other permissions.
          get rw() {
            return readAttachment(ws).auth.rw;
          },
          supportsInfinity,
          getStoredSql: (sqlId) => store.get(sqlId),
        };
        const entries = this.engine.runBatch(request.batch, context, null);
        this.cursors.open(cursorKey(request.cursorId), entries);
        return { type: "open_cursor" };
      }
      case "fetch_cursor":
        return this.#fetchCursor(cursorKey(request.cursorId), request.maxCount);
      case "close_cursor":
        this.cursors.close(cursorKey(request.cursorId));
        return { type: "close_cursor" };
      default:
        return this.engine.handle(request, { rw, supportsInfinity }, store, new ByteBudget());
    }
  }

  #fetchCursor(key: string, maxCount: number): WebSocketResponse {
    const cursor = this.cursors.use(key);
    const entries: CursorEntry[] = [];
    let bytes = 0;
    let done = false;
    while (!done && entries.length < maxCount && bytes < FETCH_BYTES) {
      try {
        const next = cursor.next();
        if (next.done) {
          done = true;
        } else {
          entries.push(next.value);
          bytes += estimateEntryBytes(next.value);
        }
      } catch (error) {
        entries.push({ type: "error", error: toErrorInfo(error) });
        done = true;
      }
    }
    return { type: "fetch_cursor", entries, done };
  }

  /** SQL texts of a connection. They are kept in storage because attachments are too small. */
  #getSqlStore(ws: WebSocket): SqlStore {
    const { kv } = this.ctx.storage;
    const { connectionId } = readAttachment(ws);
    const addBytes = (bytes: number) => {
      const attachment = readAttachment(ws);
      const storedSqlBytes = attachment.storedSqlBytes + bytes;
      ws.serializeAttachment({ ...attachment, storedSqlBytes } satisfies Attachment);
    };
    const toKey = (sqlId: number) => `${STORED_SQL_PREFIX}${connectionId}:${sqlId}`;
    return {
      get: (sqlId) => kv.get<string>(toKey(sqlId)),
      set: (sqlId, sql) => {
        if (Buffer.byteLength(sql) > MAX_STORED_SQL_BYTES) {
          throw new HranaError(
            "STORED_SQL_TOO_LARGE",
            `Stored SQL text is limited to ${MAX_STORED_SQL_BYTES} bytes`,
          );
        }
        const bytes = measureStoredSql(sql);
        assertStoredSqlFits(readAttachment(ws).storedSqlBytes + bytes);
        kv.put(toKey(sqlId), sql);
        addBytes(bytes);
      },
      delete: (sqlId) => {
        const sql = kv.get<string>(toKey(sqlId));
        if (sql === undefined) return;
        kv.delete(toKey(sqlId));
        addBytes(-measureStoredSql(sql));
      },
    };
  }

  #deleteStoredSql(isObsolete: (key: string) => boolean, prefix = STORED_SQL_PREFIX): void {
    const { kv } = this.ctx.storage;
    // Listing never creates the hidden table that backs this storage, but deleting does.
    const keys = Array.from(kv.list({ prefix }), ([key]) => key).filter(isObsolete);
    for (const key of keys) kv.delete(key);
  }

  /** Deletes SQL texts of connections that ended without a close event, such as after a crash. */
  deleteOrphanedSql(): void {
    const connected = new Set(
      this.ctx.getWebSockets().map((ws) => readAttachment(ws).connectionId),
    );
    this.#deleteStoredSql((key) => {
      const connectionId = key.slice(STORED_SQL_PREFIX.length).split(":")[0] ?? "";
      return !connected.has(connectionId);
    });
  }

  /**
   * Releases everything that belongs to a connection.
   *
   * @param ws - Connection whose cursors and stored SQL texts are deleted.
   */
  release(ws: WebSocket): void {
    const { connectionId } = readAttachment(ws);
    this.cursors.closeAll(`ws:${connectionId}:`);
    this.#deleteStoredSql(() => true, `${STORED_SQL_PREFIX}${connectionId}:`);
  }

  /**
   * Closes a connection from the server and releases its resources.
   *
   * @param ws - Connection to close.
   * @param code - Close code, usually one of {@link CloseCode}.
   * @param reason - Explanation for the client. Characters outside printable ASCII are replaced,
   * and the text is cut off after 123 bytes.
   */
  close(ws: WebSocket, code: number, reason: string): void {
    this.release(ws);
    // The protocol limits the reason to 123 bytes. All reasons are ASCII apart from client input.
    ws.close(code, reason.replace(/[^\x20-\x7e]/g, () => "?").slice(0, 123));
  }

  /**
   * Closes all connections.
   *
   * @param code - Close code, usually one of {@link CloseCode}.
   * @param reason - Explanation for the clients.
   */
  closeAll(code: number, reason: string): void {
    for (const ws of this.ctx.getWebSockets()) this.close(ws, code, reason);
  }

  /**
   * Closes the connections that use a revoked token.
   *
   * @param jti - ID of the revoked token.
   * @returns The number of closed connections.
   */
  closeByToken(jti: string): number {
    const sockets = this.ctx
      .getWebSockets()
      .filter((ws) => ws.readyState === WebSocket.OPEN && readAttachment(ws).auth.jti === jti);
    for (const ws of sockets) {
      this.close(ws, CloseCode.POLICY_VIOLATION, "API key was revoked");
    }
    return sockets.length;
  }

  /**
   * Persists an earlier expiry time for the connections that use a token.
   *
   * @param jti - ID of the token.
   * @param expiresAt - New expiry time in epoch seconds. Later times have no effect.
   */
  limitExpiry(jti: string, expiresAt: number): void {
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = readAttachment(ws);
      const { auth } = attachment;
      if (auth.jti !== jti) continue;
      const limited = { ...auth, expiresAt: Math.min(expiresAt, auth.expiresAt ?? expiresAt) };
      ws.serializeAttachment({ ...attachment, auth: limited } satisfies Attachment);
    }
  }
}
