import { DurableObject } from "cloudflare:workers";
import type { HranaAuth } from "../auth/hrana-auth";
import { ByteBudget } from "../engine/byte-budget";
import { CursorRegistry } from "../engine/cursor-registry";
import { SqlEngine } from "../engine/sql-engine";
import type { Env } from "../env";
import { HranaError, type HranaErrorInfo, toErrorInfo } from "../errors";
import { getCodec } from "../hrana/codec";
import type {
  CursorRequest,
  HranaProtocol,
  PipelineRequest,
  PipelineResponse,
  StreamResult,
} from "../hrana/protocol";
import { errorResponse } from "../http";
import { readHandshake } from "../websocket-handshake";
import { createCursorStream } from "./cursor-stream";
import { HttpStreams } from "./http-streams";
import { TokenChanges } from "./token-changes";
import { CloseCode, WebSocketSessions } from "./websocket-sessions";

/** Outcome of an RPC. Errors are values because RPC does not preserve the class of exceptions. */
export type RpcResult<Name extends string, T> =
  | ({ readonly ok: true } & { readonly [K in Name]: T })
  | { readonly ok: false; readonly error: HranaErrorInfo };

/** Prefix of the registry keys of all HTTP cursors that were opened with a token. */
const httpCursorPrefix = (jti: string) => `http:${jti}:`;

/**
 * SQLite-backed Durable Object that owns the storage of a single logical database.
 *
 * Each instance is addressed by its database UUID. It serves Hrana requests that the edge Worker
 * has decoded and authenticated, Hrana over WebSocket, and administrative operations.
 */
export class HranaDurableObject extends DurableObject<Env> {
  readonly #engine: SqlEngine;
  readonly #cursors = new CursorRegistry();
  readonly #streams = new HttpStreams();
  readonly #tokenChanges = new TokenChanges();
  readonly #sessions: WebSocketSessions;
  /** Set once the database has been deleted, which is final because UUIDs are not used again. */
  #isDestroyed = false;

  /**
   * Prepares the engine and deletes SQL texts left behind by connections that no longer exist.
   *
   * @param ctx - State and storage of this instance.
   * @param env - Worker bindings, used to verify new tokens on open connections.
   */
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#engine = new SqlEngine(ctx.storage);
    this.#sessions = new WebSocketSessions(
      ctx,
      env,
      this.#engine,
      this.#cursors,
      this.#tokenChanges,
    );
    this.#sessions.deleteOrphanedSql();
  }

  /** Releases expired resources. Runs before every request instead of on a timer. */
  #sweep(): void {
    this.#cursors.sweep();
    this.#streams.sweep();
    this.#tokenChanges.sweep();
  }

  /**
   * Checks the access of a client again, because it may have changed since the edge Worker queried
   * D1.
   *
   * @throws {@link HranaError} if the token was revoked or has expired, or if the database is gone.
   */
  #authorize(auth: HranaAuth): HranaAuth {
    if (this.#isDestroyed) throw new HranaError("AUTH_TOKEN_INACTIVE", "The database was deleted");
    return this.#tokenChanges.apply(auth);
  }

  /** Undoes connection settings that would otherwise affect other clients. */
  async #afterRequest(): Promise<void> {
    this.#engine.resetSettings();
    if (!this.#engine.needsForeignKeyReset) return;
    await this.ctx.blockConcurrencyWhile(() => this.#engine.resetForeignKeys());
  }

  /**
   * Executes a pipeline of requests on an HTTP stream.
   *
   * @param request - Decoded request.
   * @param auth - Access of the client, verified by the caller.
   * @param protocol - Protocol of the response, which determines the values it can represent.
   * @returns The response, or an error if the stream does not exist, the token was revoked, or not
   * even the errors of the requests fit into the response.
   */
  async executePipeline(
    request: PipelineRequest,
    auth: HranaAuth,
    protocol: HranaProtocol,
  ): Promise<RpcResult<"response", PipelineResponse>> {
    this.#sweep();
    try {
      const { rw, jti } = this.#authorize(auth);
      const stream = this.#streams.take(request.baton, jti);
      const client = { rw, supportsInfinity: getCodec(protocol).supportsInfinity };
      const budget = new ByteBudget();
      let isClosed = false;

      const results = request.requests.map((item): StreamResult => {
        try {
          if (isClosed) throw new HranaError("STREAM_CLOSED", "The stream is closed");
          if (item.type === "close") {
            isClosed = true;
            return { type: "ok", response: { type: "close" } };
          }
          return { type: "ok", response: this.#engine.handle(item, client, stream, budget) };
        } catch (thrown) {
          const error = toErrorInfo(thrown);
          budget.consume({ type: "error", error });
          return { type: "error", error };
        }
      });
      const baton = isClosed ? null : this.#streams.keep(stream, jti);
      return { ok: true, response: { baton, results } };
    } catch (error) {
      return { ok: false, error: toErrorInfo(error) };
    } finally {
      await this.#afterRequest();
    }
  }

  /**
   * Executes a batch on an HTTP stream and streams its results.
   *
   * @param request - Decoded request.
   * @param auth - Access of the client, verified by the caller.
   * @param protocol - Encoding of the response body.
   * @returns The encoded response body, or an error if the stream does not exist or the token was
   * revoked.
   */
  async openCursor(
    request: CursorRequest,
    auth: HranaAuth,
    protocol: HranaProtocol,
  ): Promise<RpcResult<"body", ReadableStream<Uint8Array>>> {
    this.#sweep();
    try {
      const { rw, jti } = this.#authorize(auth);
      const stream = this.#streams.take(request.baton, jti);
      const codec = getCodec(protocol);
      const context = {
        rw,
        supportsInfinity: codec.supportsInfinity,
        getStoredSql: (sqlId: number) => stream.get(sqlId),
      };
      const entries = this.#engine.runBatch(request.batch, context, null);
      const baton = this.#streams.keep(stream, jti);
      const body = createCursorStream({
        entries,
        cursors: this.#cursors,
        key: `${httpCursorPrefix(jti)}${crypto.randomUUID()}`,
        codec,
        baton,
        authorize: () => this.#authorize(auth),
        onEvent: () => this.#afterRequest(),
      });
      return { ok: true, body };
    } catch (error) {
      return { ok: false, error: toErrorInfo(error) };
    }
  }

  /**
   * Accepts a WebSocket connection that the edge Worker has authenticated.
   *
   * @param request - Upgrade request created with `createHandshake()`.
   * @returns The handshake response, or an error if the token was revoked in the meantime.
   */
  override fetch(request: Request): Response {
    try {
      const { auth, tokenHash } = readHandshake(request);
      return this.#sessions.accept(request, { auth: this.#authorize(auth), tokenHash });
    } catch (error) {
      return errorResponse(error);
    }
  }

  /**
   * Handles a message, possibly after waking up from hibernation.
   *
   * @param ws - Server side of the connection.
   * @param message - Text frame for JSON or binary frame for Protobuf.
   */
  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.#sweep();
    try {
      await this.#sessions.handleMessage(ws, message);
    } finally {
      await this.#afterRequest();
    }
  }

  /**
   * Completes the closing handshake, without which the client would wait indefinitely.
   *
   * @param ws - Server side of the connection.
   * @param code - Close code that was received. Reserved codes, which cannot be sent, are answered
   * with 1000.
   * @param reason - Close reason that was received, echoed to the client.
   */
  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    this.#sessions.release(ws);
    // Codes such as 1005 (no status) and 1006 (abnormal closure) only describe what happened. They
    // must not be sent, and `close()` rejects them.
    const isReserved = code === 1004 || code === 1005 || code === 1006 || code === 1015;
    try {
      if (isReserved) ws.close(1000);
      else ws.close(code, reason);
    } catch {
      // The connection is already gone.
    }
  }

  /**
   * Releases the resources of a connection that failed.
   *
   * @param ws - Server side of the connection.
   */
  override webSocketError(ws: WebSocket): void {
    this.#sessions.release(ws);
  }

  /**
   * Returns the database size.
   *
   * @returns The size in bytes, including indexes and free pages.
   */
  getDatabaseSize(): number {
    return this.ctx.storage.sql.databaseSize;
  }

  /**
   * Returns a bookmark of the current state for point-in-time recovery.
   *
   * @returns The bookmark, which can be passed to {@link prepareRestore}.
   */
  async getCurrentBookmark(): Promise<string> {
    return this.ctx.storage.getCurrentBookmark();
  }

  /**
   * Ends the use of a token immediately. Must be called after D1 has been updated.
   *
   * @param jti - ID of the revoked token.
   * @returns The number of WebSocket connections that were closed.
   */
  revokeToken(jti: string): number {
    this.#tokenChanges.revoke(jti);
    this.#cursors.closeAll(httpCursorPrefix(jti));
    return this.#sessions.closeByToken(jti);
  }

  /**
   * Shortens the lifetime of a token. Must be called after D1 has been updated.
   *
   * No timer is set. WebSocket connections stay open, but every request after the expiry fails until
   * the client authenticates again.
   *
   * @param jti - ID of the token.
   * @param expiresAtEpochSec - New expiry time in epoch seconds. Later times have no effect.
   */
  updateTokenExpiry(jti: string, expiresAtEpochSec: number): void {
    this.#tokenChanges.limitExpiry(jti, expiresAtEpochSec);
    this.#sessions.limitExpiry(jti, expiresAtEpochSec);
  }

  /**
   * Deletes all contents of the database and disconnects its clients, which may reconnect.
   *
   * @returns The size of the empty database in bytes.
   */
  async resetDatabase(): Promise<number> {
    await this.#deleteEverything(CloseCode.SERVICE_RESTART, "The database was reset");
    return this.ctx.storage.sql.databaseSize;
  }

  /**
   * Deletes all storage of a database that is being removed, and disconnects its clients.
   *
   * The caller must delete the database from D1 first, so that no client can reconnect.
   */
  async destroyDatabase(): Promise<void> {
    // Requests that were authenticated before must not create new storage that nobody can delete.
    this.#isDestroyed = true;
    await this.#deleteEverything(CloseCode.POLICY_VIOLATION, "The database was deleted");
  }

  async #deleteEverything(code: number, reason: string): Promise<void> {
    this.#sessions.closeAll(code, reason);
    this.#cursors.closeAll("");
    this.#streams.clear();
    await this.ctx.blockConcurrencyWhile(() => this.ctx.storage.deleteAll());
    this.#engine.afterDeletion();
  }

  /**
   * Performs the first of two steps to restore the database to an earlier state.
   *
   * The restoration takes effect when the Durable Object restarts. Restarting is a separate call,
   * because it would discard the return value before the caller can persist it.
   *
   * @param bookmarkOrTimestamp - Bookmark, or a time within the last 30 days in epoch seconds.
   * @returns A bookmark that undoes the restoration when it is restored in turn.
   */
  async prepareRestore(bookmarkOrTimestamp: string | number): Promise<string> {
    const { storage } = this.ctx;
    const bookmark =
      typeof bookmarkOrTimestamp === "string"
        ? bookmarkOrTimestamp
        : await storage.getBookmarkForTime(bookmarkOrTimestamp * 1000);
    return storage.onNextSessionRestoreBookmark(bookmark);
  }

  /**
   * Performs the second step of a restoration by restarting the Durable Object.
   *
   * This call always rejects, because the restart also aborts the call itself. The caller must
   * ignore that error.
   */
  async restart(): Promise<never> {
    try {
      this.#sessions.closeAll(CloseCode.SERVICE_RESTART, "The database is restarting");
      this.#cursors.closeAll("");
      // Persists the scheduled restoration and sends the close frames.
      await this.ctx.storage.sync();
    } finally {
      // A restoration that remains scheduled would happen at any later restart and discard all
      // changes made until then.
      this.ctx.abort("The database is restarting");
    }
    throw new Error("The database is restarting");
  }
}
