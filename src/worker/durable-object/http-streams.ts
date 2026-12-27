import type { SqlStore } from "../engine/sql-engine";
import { HranaError } from "../errors";
import { assertStoredSqlFits, measureStoredSql } from "./stored-sql";

/** Time after which a stream that nobody continues is closed. */
export const STREAM_IDLE_TIMEOUT_MS = 60_000;

/** SQL texts that belong to one HTTP stream. */
export class HttpStream implements SqlStore {
  readonly #texts = new Map<number, string>();
  #bytes = 0;

  /** @param getOtherBytes - Returns the total size of the texts of all other streams. */
  constructor(private readonly getOtherBytes: () => number) {}

  /** Total size of the texts. */
  get bytes(): number {
    return this.#bytes;
  }

  /**
   * Looks up a stored SQL text.
   *
   * @param sqlId - ID that the client chose.
   * @returns The SQL text, or `undefined` if the ID is not in use.
   */
  get(sqlId: number): string | undefined {
    return this.#texts.get(sqlId);
  }

  /**
   * Stores an SQL text.
   *
   * @param sqlId - ID that the client chose. It must not be in use, or the size is counted twice.
   * @param sql - SQL text to store.
   * @throws {@link HranaError} `STORED_SQL_TOO_LARGE` if the texts of all streams together exceed
   * the limit.
   */
  set(sqlId: number, sql: string): void {
    const bytes = this.#bytes + measureStoredSql(sql);
    assertStoredSqlFits(this.getOtherBytes() + bytes);
    this.#texts.set(sqlId, sql);
    this.#bytes = bytes;
  }

  /**
   * Deletes an SQL text and releases its share of the size limit. Unknown IDs are ignored.
   *
   * @param sqlId - ID that the client chose.
   */
  delete(sqlId: number): void {
    const sql = this.#texts.get(sqlId);
    if (sql === undefined) return;
    this.#texts.delete(sqlId);
    this.#bytes -= measureStoredSql(sql);
  }
}

/**
 * Keeps the state of HTTP streams between requests.
 *
 * Expired streams are removed when the next request arrives. A timer would keep the Durable Object
 * in memory. If the Durable Object is evicted, clients have to open a new stream.
 */
export class HttpStreams {
  readonly #streams = new Map<string, { stream: HttpStream; jti: string; expiresAt: number }>();

  /**
   * Takes the stream that a baton refers to. Every baton is valid only once.
   *
   * @param baton - Baton of the previous response, or `null` to open a new stream.
   * @param jti - Token of the client. A stream can only be continued with the same token.
   * @returns The stream, which is not counted among the kept ones until {@link keep} is called.
   * @throws {@link HranaError} `BATON_INVALID` if there is no such stream.
   */
  take(baton: string | null, jti: string): HttpStream {
    if (baton === null) return new HttpStream(() => this.#keptBytes());
    const entry = this.#streams.get(baton);
    if (entry === undefined || entry.jti !== jti || entry.expiresAt <= Date.now()) {
      throw new HranaError("BATON_INVALID", "The stream does not exist or has expired");
    }
    this.#streams.delete(baton);
    return entry.stream;
  }

  /**
   * Keeps a stream for the next request.
   *
   * @param stream - Stream returned by {@link take}.
   * @param jti - ID of the only token that may continue the stream.
   * @returns The unguessable baton that identifies it.
   */
  keep(stream: HttpStream, jti: string): string {
    const baton = crypto.randomUUID();
    this.#streams.set(baton, { stream, jti, expiresAt: Date.now() + STREAM_IDLE_TIMEOUT_MS });
    return baton;
  }

  /** Closes all expired streams. */
  sweep(): void {
    const now = Date.now();
    for (const [baton, { expiresAt }] of this.#streams) {
      if (expiresAt <= now) this.#streams.delete(baton);
    }
  }

  /** Closes all streams. */
  clear(): void {
    this.#streams.clear();
  }

  #keptBytes(): number {
    let bytes = 0;
    for (const { stream } of this.#streams.values()) bytes += stream.bytes;
    return bytes;
  }
}
