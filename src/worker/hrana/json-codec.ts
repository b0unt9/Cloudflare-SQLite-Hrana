import { Buffer } from "node:buffer";
import { HranaError } from "../errors";
import type { HranaCodec } from "./codec";
import { JsonReader } from "./json-reader";
import {
  type Batch,
  type BatchCond,
  type ClientMessage,
  type CursorEntry,
  MAX_CONDITION_DEPTH,
  type SqlRequest,
  type SqlSource,
  type Stmt,
  type StmtResult,
  type StreamRequest,
  type StreamResponse,
  type WebSocketRequest,
  type WebSocketResponse,
} from "./protocol";
import type { HranaValue } from "./value";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function parseJson(data: string | ArrayBuffer | Uint8Array): unknown {
  try {
    return JSON.parse(typeof data === "string" ? data : decoder.decode(data));
  } catch {
    throw new HranaError("PROTOCOL_ERROR", "Message is not valid JSON");
  }
}

/** Decodes Base64 data with or without padding, or returns `null` if it is malformed. */
function decodeBase64(text: string): Uint8Array | null {
  let length = text.length;
  while (length > 0 && text.length - length < 2 && text.charAt(length - 1) === "=") length--;
  // Buffer.from() skips invalid characters, which would silently store other data than intended.
  const bytes = Buffer.from(text, "base64");
  if (length % 4 === 1 || bytes.byteLength !== Math.floor((length * 3) / 4)) return null;
  // The result may be a view of a shared pool, so copy the bytes out of it.
  return new Uint8Array(bytes);
}

function readValue(reader: JsonReader): HranaValue {
  const type = reader.string("type");
  switch (type) {
    case "null":
      return { type };
    case "integer": {
      const text = reader.string("value");
      // The length limit keeps BigInt from parsing arbitrarily long input.
      if (!/^[+-]?\d{1,20}$/.test(text)) throw reader.invalid("value", "a decimal integer");
      return { type, value: BigInt(text) };
    }
    case "float":
      return { type, value: reader.number("value") };
    case "text":
      return { type, value: reader.string("value") };
    case "blob": {
      const bytes = decodeBase64(reader.string("base64"));
      if (bytes === null) throw reader.invalid("base64", "Base64 data");
      return { type, value: bytes };
    }
    default:
      throw reader.invalid("type", "a value type");
  }
}

function readSqlSource(reader: JsonReader): SqlSource {
  if (reader.has("sql") === reader.has("sql_id")) {
    throw new HranaError("PROTOCOL_ERROR", "Exactly one of sql and sql_id must be specified");
  }
  return reader.has("sql") ? { sql: reader.string("sql") } : { sqlId: reader.int32("sql_id") };
}

function readStmt(reader: JsonReader): Stmt {
  return {
    source: readSqlSource(reader),
    args: reader.objects("args", readValue),
    namedArgs: reader.objects("named_args", (arg) => ({
      name: arg.string("name"),
      value: readValue(arg.object("value")),
    })),
    wantRows: reader.boolean("want_rows", true),
  };
}

function readCondition(reader: JsonReader, version: 2 | 3, depth = 1): BatchCond {
  if (depth > MAX_CONDITION_DEPTH) {
    throw new HranaError("PROTOCOL_ERROR", "Batch condition is nested too deeply");
  }
  const readNested = (nested: JsonReader) => readCondition(nested, version, depth + 1);
  const type = reader.string("type");
  switch (type) {
    case "ok":
    case "error":
      return { type, step: reader.uint32("step") };
    case "not":
      return { type, cond: readNested(reader.object("cond")) };
    case "and":
    case "or":
      return { type, conds: reader.objects("conds", readNested) };
    case "is_autocommit":
      if (version >= 3) return { type };
      break;
  }
  throw reader.invalid("type", `a Hrana ${version} condition type`);
}

function readBatch(reader: JsonReader, version: 2 | 3): Batch {
  return {
    steps: reader.objects("steps", (step) => ({
      condition: step.has("condition") ? readCondition(step.object("condition"), version) : null,
      stmt: readStmt(step.object("stmt")),
    })),
  };
}

/** Reads the requests that HTTP and WebSocket share, or returns `null` for any other type. */
function readSqlRequest(reader: JsonReader, type: string, version: 2 | 3): SqlRequest | null {
  switch (type) {
    case "execute":
      return { type, stmt: readStmt(reader.object("stmt")) };
    case "batch":
      return { type, batch: readBatch(reader.object("batch"), version) };
    case "sequence":
    case "describe":
      return { type, source: readSqlSource(reader) };
    case "store_sql":
      return { type, sqlId: reader.int32("sql_id"), sql: reader.string("sql") };
    case "close_sql":
      return { type, sqlId: reader.int32("sql_id") };
    case "get_autocommit":
      return version >= 3 ? { type } : null;
    default:
      return null;
  }
}

function readStreamRequest(reader: JsonReader, version: 2 | 3): StreamRequest {
  const type = reader.string("type");
  if (type === "close") return { type };
  const request = readSqlRequest(reader, type, version);
  if (request === null) throw reader.invalid("type", `a Hrana ${version} request type`);
  return request;
}

function readWebSocketRequest(reader: JsonReader, version: 2 | 3): WebSocketRequest {
  const type = reader.string("type");
  if (type === "open_stream" || type === "close_stream") {
    return { type, streamId: reader.int32("stream_id") };
  }
  if (version >= 3) {
    switch (type) {
      case "open_cursor":
        return {
          type,
          streamId: reader.int32("stream_id"),
          cursorId: reader.int32("cursor_id"),
          batch: readBatch(reader.object("batch"), version),
        };
      case "fetch_cursor":
        return {
          type,
          cursorId: reader.int32("cursor_id"),
          maxCount: reader.uint32("max_count"),
        };
      case "close_cursor":
        return { type, cursorId: reader.int32("cursor_id") };
    }
  }
  const request = readSqlRequest(reader, type, version);
  if (request === null) throw reader.invalid("type", `a Hrana ${version} request type`);
  return request;
}

function readClientMessage(reader: JsonReader, version: 2 | 3): ClientMessage {
  const type = reader.string("type");
  switch (type) {
    case "hello":
      return { type, jwt: reader.optionalString("jwt") };
    case "request":
      return {
        type,
        requestId: reader.int32("request_id"),
        request: readWebSocketRequest(reader.object("request"), version),
      };
    default:
      throw reader.invalid("type", "a message type");
  }
}

function writeValue(value: SqlStorageValue): object {
  if (value === null) return { type: "null" };
  if (typeof value === "string") return { type: "text", value };
  if (typeof value === "number") {
    // SQLite returns integers as numbers, so whole numbers cannot be told apart from REAL values.
    if (Number.isSafeInteger(value)) return { type: "integer", value: String(value) };
    if (!Number.isFinite(value)) {
      // JSON.stringify() would silently write null.
      throw new HranaError("FLOAT_NOT_FINITE", "JSON cannot represent an infinite number");
    }
    return { type: "float", value };
  }
  return { type: "blob", base64: Buffer.from(value).toString("base64") };
}

const writeRow = (row: readonly SqlStorageValue[]) => row.map(writeValue);
const writeColumns = (columns: readonly string[]) =>
  columns.map((name) => ({ name, decltype: null }));
const writeRowid = (rowid: bigint | null) => rowid?.toString() ?? null;

function writeStmtResult(result: StmtResult): object {
  return {
    cols: writeColumns(result.columns),
    rows: result.rows.map(writeRow),
    affected_row_count: result.affectedRowCount,
    last_insert_rowid: writeRowid(result.lastInsertRowid),
  };
}

function writeCursorEntry(entry: CursorEntry): object {
  switch (entry.type) {
    case "step_begin":
      return { type: entry.type, step: entry.step, cols: writeColumns(entry.columns) };
    case "row":
      return { type: entry.type, row: writeRow(entry.row) };
    case "step_end":
      return {
        type: entry.type,
        affected_row_count: entry.affectedRowCount,
        last_insert_rowid: writeRowid(entry.lastInsertRowid),
      };
    default:
      return entry;
  }
}

function writeResponse(response: StreamResponse | WebSocketResponse): object {
  switch (response.type) {
    case "execute":
      return { type: response.type, result: writeStmtResult(response.result) };
    case "batch":
      return {
        type: response.type,
        result: {
          step_results: response.result.stepResults.map((step) => step && writeStmtResult(step)),
          step_errors: response.result.stepErrors,
        },
      };
    case "get_autocommit":
      return { type: response.type, is_autocommit: response.isAutocommit };
    case "fetch_cursor":
      return {
        type: response.type,
        entries: response.entries.map(writeCursorEntry),
        done: response.done,
      };
    default:
      return { type: response.type };
  }
}

const encodeLine = (value: object) => encoder.encode(`${JSON.stringify(value)}\n`);

/**
 * Creates the codec for the JSON encoding.
 *
 * @param version - Protocol version. Structures introduced in Hrana 3 are rejected in version 2.
 * @returns A stateless codec.
 */
export function createJsonCodec(version: 2 | 3): HranaCodec {
  return {
    contentType: "application/json",
    cursorContentType: "application/x-ndjson",
    supportsInfinity: false,

    decodePipelineRequest(body) {
      const reader = new JsonReader(parseJson(body), "body");
      return {
        baton: reader.optionalString("baton"),
        requests: reader.objects("requests", (request) => readStreamRequest(request, version)),
      };
    },
    encodePipelineResponse({ baton, results }) {
      return JSON.stringify({
        baton,
        base_url: null,
        results: results.map((result) =>
          result.type === "ok"
            ? { type: result.type, response: writeResponse(result.response) }
            : result,
        ),
      });
    },

    decodeCursorRequest(body) {
      const reader = new JsonReader(parseJson(body), "body");
      return {
        baton: reader.optionalString("baton"),
        batch: readBatch(reader.object("batch"), version),
      };
    },
    encodeCursorHeader(baton) {
      return encodeLine({ baton, base_url: null });
    },
    encodeCursorEntry(entry) {
      return encodeLine(writeCursorEntry(entry));
    },

    decodeClientMessage(data) {
      if (typeof data !== "string") {
        throw new HranaError("PROTOCOL_ERROR", "Expected a text frame");
      }
      return readClientMessage(new JsonReader(parseJson(data), "message"), version);
    },
    encodeServerMessage(message) {
      if (message.type === "hello_ok" || message.type === "hello_error") {
        return JSON.stringify(message);
      }
      const { type, requestId } = message;
      return JSON.stringify(
        type === "response_ok"
          ? { type, request_id: requestId, response: writeResponse(message.response) }
          : { type, request_id: requestId, error: message.error },
      );
    },
  };
}
