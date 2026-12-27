import type { HranaErrorInfo } from "../errors";
import type { HranaNamedArg, HranaValue } from "./value";

/**
 * Protocol structures, independent of their wire encoding.
 *
 * Rows hold the values that Durable Object SQLite returns instead of tagged {@link HranaValue}
 * objects. That keeps large results compact in memory and in RPC messages.
 */

/** Protocol version and encoding, named after the WebSocket subprotocol. */
export type HranaProtocol = "hrana2" | "hrana3" | "hrana3-protobuf";

/** SQL text that is given directly or by the ID under which it was stored. */
export type SqlSource = { readonly sql: string } | { readonly sqlId: number };

/** A statement with its arguments. */
export interface Stmt {
  readonly source: SqlSource;
  readonly args: readonly HranaValue[];
  readonly namedArgs: readonly HranaNamedArg[];
  /** Whether to return the rows that the statement produces. */
  readonly wantRows: boolean;
}

/** Condition that decides whether a batch step runs. */
export type BatchCond =
  | { readonly type: "ok"; readonly step: number }
  | { readonly type: "error"; readonly step: number }
  | { readonly type: "not"; readonly cond: BatchCond }
  | { readonly type: "and"; readonly conds: readonly BatchCond[] }
  | { readonly type: "or"; readonly conds: readonly BatchCond[] }
  | { readonly type: "is_autocommit" };

/** Maximum nesting depth of a {@link BatchCond}, which bounds the recursion of its evaluation. */
export const MAX_CONDITION_DEPTH = 100;

/** A statement of a batch. It always runs if its condition is `null`. */
export interface BatchStep {
  readonly condition: BatchCond | null;
  readonly stmt: Stmt;
}

/** Statements that are executed in order. */
export interface Batch {
  readonly steps: readonly BatchStep[];
}

/** Values of one result row, in the order of its columns. */
export type Row = readonly SqlStorageValue[];

/** Complete result of one statement. The row ID is `null` unless the statement modified data. */
export interface StmtResult {
  /** Column names. Durable Object SQLite does not expose declared types. */
  readonly columns: readonly string[];
  readonly rows: readonly Row[];
  readonly affectedRowCount: number;
  readonly lastInsertRowid: bigint | null;
}

/** Results by step index. Both entries of a skipped step are `null`. */
export interface BatchResult {
  readonly stepResults: readonly (StmtResult | null)[];
  readonly stepErrors: readonly (HranaErrorInfo | null)[];
}

/** One item in the incremental result of a batch. */
export type CursorEntry =
  | { readonly type: "step_begin"; readonly step: number; readonly columns: readonly string[] }
  | { readonly type: "row"; readonly row: Row }
  | {
      readonly type: "step_end";
      readonly affectedRowCount: number;
      readonly lastInsertRowid: bigint | null;
    }
  | { readonly type: "step_error"; readonly step: number; readonly error: HranaErrorInfo }
  /** The whole batch failed. Always the last entry. */
  | { readonly type: "error"; readonly error: HranaErrorInfo };

/** Requests that HTTP streams and WebSocket connections have in common. */
export type SqlRequest =
  | { readonly type: "execute"; readonly stmt: Stmt }
  | { readonly type: "batch"; readonly batch: Batch }
  | { readonly type: "sequence"; readonly source: SqlSource }
  | { readonly type: "describe"; readonly source: SqlSource }
  | { readonly type: "store_sql"; readonly sqlId: number; readonly sql: string }
  | { readonly type: "close_sql"; readonly sqlId: number }
  | { readonly type: "get_autocommit" };

/** Successful responses to {@link SqlRequest}. */
export type SqlResponse =
  | { readonly type: "execute"; readonly result: StmtResult }
  | { readonly type: "batch"; readonly result: BatchResult }
  | { readonly type: "sequence" }
  | { readonly type: "store_sql" }
  | { readonly type: "close_sql" }
  | { readonly type: "get_autocommit"; readonly isAutocommit: boolean };

/** A request in an HTTP pipeline. */
export type StreamRequest = SqlRequest | { readonly type: "close" };
/** Successful responses to {@link StreamRequest}. */
export type StreamResponse = SqlResponse | { readonly type: "close" };

/**
 * Outcome of a single request in an HTTP pipeline. An error does not stop the requests after it.
 */
export type StreamResult =
  | { readonly type: "ok"; readonly response: StreamResponse }
  | { readonly type: "error"; readonly error: HranaErrorInfo };

/** Body of an HTTP pipeline request. */
export interface PipelineRequest {
  /** Identifies an existing stream, or `null` to open a new one. */
  readonly baton: string | null;
  readonly requests: readonly StreamRequest[];
}

/** Body of an HTTP pipeline response, with one result per request. */
export interface PipelineResponse {
  /** Identifies the stream in the next request, or `null` if it is closed. */
  readonly baton: string | null;
  readonly results: readonly StreamResult[];
}

/** Body of an HTTP cursor request. A `null` baton opens a new stream. */
export interface CursorRequest {
  readonly baton: string | null;
  readonly batch: Batch;
}

/** A request on a WebSocket connection. */
export type WebSocketRequest =
  | SqlRequest
  | { readonly type: "open_stream"; readonly streamId: number }
  | { readonly type: "close_stream"; readonly streamId: number }
  | {
      readonly type: "open_cursor";
      readonly streamId: number;
      readonly cursorId: number;
      readonly batch: Batch;
    }
  | { readonly type: "fetch_cursor"; readonly cursorId: number; readonly maxCount: number }
  | { readonly type: "close_cursor"; readonly cursorId: number };

/** Successful responses to {@link WebSocketRequest}. */
export type WebSocketResponse =
  | SqlResponse
  | { readonly type: "open_stream" }
  | { readonly type: "close_stream" }
  | { readonly type: "open_cursor" }
  | {
      readonly type: "fetch_cursor";
      readonly entries: readonly CursorEntry[];
      readonly done: boolean;
    }
  | { readonly type: "close_cursor" };

/** A message from a WebSocket client. The first one must be `hello`. */
export type ClientMessage =
  | { readonly type: "hello"; readonly jwt: string | null }
  | { readonly type: "request"; readonly requestId: number; readonly request: WebSocketRequest };

/** A message to a WebSocket client. Responses carry the ID of their request. */
export type ServerMessage =
  | { readonly type: "hello_ok" }
  | { readonly type: "hello_error"; readonly error: HranaErrorInfo }
  | {
      readonly type: "response_ok";
      readonly requestId: number;
      readonly response: WebSocketResponse;
    }
  | { readonly type: "response_error"; readonly requestId: number; readonly error: HranaErrorInfo };
