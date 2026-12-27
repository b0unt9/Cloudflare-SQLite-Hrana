import {
  create,
  type DescMessage,
  fromBinary,
  type MessageInitShape,
  type MessageShape,
  toBinary,
} from "@bufbuild/protobuf";
import { sizeDelimitedEncode } from "@bufbuild/protobuf/wire";
import { HranaError } from "../errors";
import {
  CursorReqBodySchema,
  CursorRespBodySchema,
  PipelineReqBodySchema,
  PipelineRespBodySchema,
  type StreamRequest as StreamRequestMessage,
  type StreamResponseSchema,
} from "../generated/hrana/http_pb";
import {
  type BatchCond as BatchCondMessage,
  type Batch as BatchMessage,
  type BatchResultSchema,
  CursorEntrySchema,
  type RowSchema,
  type Stmt as StmtMessage,
  type StmtResultSchema,
  type Value as ValueMessage,
  type ValueSchema,
} from "../generated/hrana/shared_pb";
import {
  ClientMsgSchema,
  type RequestMsg as RequestMessage,
  type ResponseOkMsgSchema,
  ServerMsgSchema,
} from "../generated/hrana/ws_pb";
import type { HranaCodec } from "./codec";
import {
  type Batch,
  type BatchCond,
  type BatchResult,
  type CursorEntry,
  MAX_CONDITION_DEPTH,
  type Row,
  type SqlSource,
  type Stmt,
  type StmtResult,
  type StreamRequest,
  type StreamResponse,
  type WebSocketRequest,
  type WebSocketResponse,
} from "./protocol";
import type { HranaValue } from "./value";

function decode<Schema extends DescMessage>(
  schema: Schema,
  data: Uint8Array,
): MessageShape<Schema> {
  try {
    return fromBinary(schema, data);
  } catch {
    throw new HranaError("PROTOCOL_ERROR", "Message is not valid Protobuf");
  }
}

/** Returns a message field that the protocol requires, although Protobuf makes it optional. */
function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) {
    throw new HranaError("PROTOCOL_ERROR", `Field ${name} is missing`);
  }
  return value;
}

function readValue(message: ValueMessage | undefined): HranaValue {
  const value = message?.value;
  switch (value?.case) {
    case "null":
      return { type: "null" };
    case "integer":
      return { type: "integer", value: value.value };
    case "float":
      return { type: "float", value: value.value };
    case "text":
      return { type: "text", value: value.value };
    case "blob":
      // The decoded bytes are a view of the whole message, so copy them out of it.
      return { type: "blob", value: value.value.slice() };
    default:
      throw new HranaError("PROTOCOL_ERROR", "A value has an unknown type");
  }
}

function readSqlSource(message: { sql?: string; sqlId?: number }): SqlSource {
  if (message.sql !== undefined && message.sqlId === undefined) return { sql: message.sql };
  if (message.sql === undefined && message.sqlId !== undefined) return { sqlId: message.sqlId };
  throw new HranaError("PROTOCOL_ERROR", "Exactly one of sql and sql_id must be specified");
}

function readStmt(message: StmtMessage | undefined): Stmt {
  const stmt = required(message, "stmt");
  return {
    source: readSqlSource(stmt),
    args: stmt.args.map(readValue),
    namedArgs: stmt.namedArgs.map(({ name, value }) => ({ name, value: readValue(value) })),
    wantRows: stmt.wantRows ?? true,
  };
}

function readCondition(message: BatchCondMessage, depth = 1): BatchCond {
  if (depth > MAX_CONDITION_DEPTH) {
    throw new HranaError("PROTOCOL_ERROR", "Batch condition is nested too deeply");
  }
  const { cond } = message;
  switch (cond.case) {
    case "stepOk":
      return { type: "ok", step: cond.value };
    case "stepError":
      return { type: "error", step: cond.value };
    case "not":
      return { type: "not", cond: readCondition(cond.value, depth + 1) };
    case "and":
    case "or":
      return {
        type: cond.case,
        conds: cond.value.conds.map((nested) => readCondition(nested, depth + 1)),
      };
    case "isAutocommit":
      return { type: "is_autocommit" };
    default:
      throw new HranaError("PROTOCOL_ERROR", "A batch condition has an unknown type");
  }
}

function readBatch(message: BatchMessage | undefined): Batch {
  return {
    steps: required(message, "batch").steps.map(({ condition, stmt }) => ({
      condition: condition === undefined ? null : readCondition(condition),
      stmt: readStmt(stmt),
    })),
  };
}

function readStreamRequest({ request }: StreamRequestMessage): StreamRequest {
  switch (request.case) {
    case "close":
      return { type: "close" };
    case "execute":
      return { type: "execute", stmt: readStmt(request.value.stmt) };
    case "batch":
      return { type: "batch", batch: readBatch(request.value.batch) };
    case "sequence":
    case "describe":
      return { type: request.case, source: readSqlSource(request.value) };
    case "storeSql":
      return { type: "store_sql", sqlId: request.value.sqlId, sql: request.value.sql };
    case "closeSql":
      return { type: "close_sql", sqlId: request.value.sqlId };
    case "getAutocommit":
      return { type: "get_autocommit" };
    default:
      throw new HranaError("PROTOCOL_ERROR", "A request has an unknown type");
  }
}

function readWebSocketRequest({ request }: RequestMessage): WebSocketRequest {
  switch (request.case) {
    case "openStream":
      return { type: "open_stream", streamId: request.value.streamId };
    case "closeStream":
      return { type: "close_stream", streamId: request.value.streamId };
    case "execute":
      return { type: "execute", stmt: readStmt(request.value.stmt) };
    case "batch":
      return { type: "batch", batch: readBatch(request.value.batch) };
    case "openCursor": {
      const { streamId, cursorId, batch } = request.value;
      return { type: "open_cursor", streamId, cursorId, batch: readBatch(batch) };
    }
    case "closeCursor":
      return { type: "close_cursor", cursorId: request.value.cursorId };
    case "fetchCursor": {
      const { cursorId, maxCount } = request.value;
      return { type: "fetch_cursor", cursorId, maxCount };
    }
    case "sequence":
    case "describe":
      return { type: request.case, source: readSqlSource(request.value) };
    case "storeSql":
      return { type: "store_sql", sqlId: request.value.sqlId, sql: request.value.sql };
    case "closeSql":
      return { type: "close_sql", sqlId: request.value.sqlId };
    case "getAutocommit":
      return { type: "get_autocommit" };
    default:
      throw new HranaError("PROTOCOL_ERROR", "A request has an unknown type");
  }
}

function writeValue(value: SqlStorageValue): MessageInitShape<typeof ValueSchema> {
  if (value === null) return { value: { case: "null", value: {} } };
  if (typeof value === "string") return { value: { case: "text", value } };
  if (typeof value === "number") {
    return Number.isSafeInteger(value)
      ? { value: { case: "integer", value: BigInt(value) } }
      : { value: { case: "float", value } };
  }
  return { value: { case: "blob", value: new Uint8Array(value) } };
}

const writeRow = (row: Row): MessageInitShape<typeof RowSchema> => ({
  values: row.map(writeValue),
});
const writeColumns = (columns: readonly string[]) => columns.map((name) => ({ name }));

/** Fields that both statement results and `step_end` entries have. */
function writeCounts(result: { affectedRowCount: number; lastInsertRowid: bigint | null }) {
  const affectedRowCount = BigInt(result.affectedRowCount);
  const { lastInsertRowid } = result;
  return lastInsertRowid === null ? { affectedRowCount } : { affectedRowCount, lastInsertRowid };
}

function writeStmtResult(result: StmtResult): MessageInitShape<typeof StmtResultSchema> {
  return {
    cols: writeColumns(result.columns),
    rows: result.rows.map(writeRow),
    ...writeCounts(result),
  };
}

/** Turns a list with gaps into a map from the index to the entries that are present. */
function toIndexMap<T, U>(items: readonly (T | null)[], write: (item: T) => U): Record<number, U> {
  return Object.fromEntries(
    items.flatMap((item, i) => (item === null ? [] : [[i, write(item)] as const])),
  );
}

function writeBatchResult(result: BatchResult): MessageInitShape<typeof BatchResultSchema> {
  return {
    stepResults: toIndexMap(result.stepResults, writeStmtResult),
    stepErrors: toIndexMap(result.stepErrors, ({ message, code }) => ({ message, code })),
  };
}

function writeCursorEntry(entry: CursorEntry): MessageInitShape<typeof CursorEntrySchema> {
  switch (entry.type) {
    case "step_begin":
      return {
        entry: {
          case: "stepBegin",
          value: { step: entry.step, cols: writeColumns(entry.columns) },
        },
      };
    case "row":
      return { entry: { case: "row", value: writeRow(entry.row) } };
    case "step_end":
      return { entry: { case: "stepEnd", value: writeCounts(entry) } };
    case "step_error":
      return { entry: { case: "stepError", value: { step: entry.step, error: entry.error } } };
    case "error":
      return { entry: { case: "error", value: entry.error } };
  }
}

function writeStreamResponse(
  response: StreamResponse,
): MessageInitShape<typeof StreamResponseSchema> {
  switch (response.type) {
    case "close":
    case "sequence":
      return { response: { case: response.type, value: {} } };
    case "execute":
      return { response: { case: "execute", value: { result: writeStmtResult(response.result) } } };
    case "batch":
      return { response: { case: "batch", value: { result: writeBatchResult(response.result) } } };
    case "store_sql":
      return { response: { case: "storeSql", value: {} } };
    case "close_sql":
      return { response: { case: "closeSql", value: {} } };
    case "get_autocommit":
      return {
        response: { case: "getAutocommit", value: { isAutocommit: response.isAutocommit } },
      };
  }
}

function writeWebSocketResponse(
  response: WebSocketResponse,
): NonNullable<MessageInitShape<typeof ResponseOkMsgSchema>["response"]> {
  switch (response.type) {
    case "open_stream":
      return { case: "openStream", value: {} };
    case "close_stream":
      return { case: "closeStream", value: {} };
    case "execute":
      return { case: "execute", value: { result: writeStmtResult(response.result) } };
    case "batch":
      return { case: "batch", value: { result: writeBatchResult(response.result) } };
    case "open_cursor":
      return { case: "openCursor", value: {} };
    case "close_cursor":
      return { case: "closeCursor", value: {} };
    case "fetch_cursor":
      return {
        case: "fetchCursor",
        value: { entries: response.entries.map(writeCursorEntry), done: response.done },
      };
    case "sequence":
      return { case: "sequence", value: {} };
    case "store_sql":
      return { case: "storeSql", value: {} };
    case "close_sql":
      return { case: "closeSql", value: {} };
    case "get_autocommit":
      return { case: "getAutocommit", value: { isAutocommit: response.isAutocommit } };
  }
}

const batonField = (baton: string | null) => (baton === null ? {} : { baton });

/** Codec for the Protobuf encoding of Hrana 3. */
export const protobufCodec: HranaCodec = {
  contentType: "application/x-protobuf",
  cursorContentType: "application/octet-stream",
  supportsInfinity: true,

  decodePipelineRequest(body) {
    const message = decode(PipelineReqBodySchema, body);
    return { baton: message.baton ?? null, requests: message.requests.map(readStreamRequest) };
  },
  encodePipelineResponse({ baton, results }) {
    const message = create(PipelineRespBodySchema, {
      ...batonField(baton),
      results: results.map((result) =>
        result.type === "ok"
          ? { result: { case: "ok" as const, value: writeStreamResponse(result.response) } }
          : { result: { case: "error" as const, value: result.error } },
      ),
    });
    return toBinary(PipelineRespBodySchema, message);
  },

  decodeCursorRequest(body) {
    const message = decode(CursorReqBodySchema, body);
    return { baton: message.baton ?? null, batch: readBatch(message.batch) };
  },
  encodeCursorHeader(baton) {
    return sizeDelimitedEncode(
      CursorRespBodySchema,
      create(CursorRespBodySchema, batonField(baton)),
    );
  },
  encodeCursorEntry(entry) {
    return sizeDelimitedEncode(
      CursorEntrySchema,
      create(CursorEntrySchema, writeCursorEntry(entry)),
    );
  },

  decodeClientMessage(data) {
    if (typeof data === "string") {
      throw new HranaError("PROTOCOL_ERROR", "Expected a binary frame");
    }
    const { msg } = decode(ClientMsgSchema, new Uint8Array(data));
    switch (msg.case) {
      case "hello":
        return { type: "hello", jwt: msg.value.jwt ?? null };
      case "request":
        return {
          type: "request",
          requestId: msg.value.requestId,
          request: readWebSocketRequest(msg.value),
        };
      default:
        throw new HranaError("PROTOCOL_ERROR", "The message has an unknown type");
    }
  },
  encodeServerMessage(message) {
    const write = (): MessageInitShape<typeof ServerMsgSchema> => {
      switch (message.type) {
        case "hello_ok":
          return { msg: { case: "helloOk", value: {} } };
        case "hello_error":
          return { msg: { case: "helloError", value: { error: message.error } } };
        case "response_ok": {
          const response = writeWebSocketResponse(message.response);
          return {
            msg: { case: "responseOk", value: { requestId: message.requestId, response } },
          };
        }
        case "response_error": {
          const { requestId, error } = message;
          return { msg: { case: "responseError", value: { requestId, error } } };
        }
      }
    };
    return toBinary(ServerMsgSchema, create(ServerMsgSchema, write()));
  },
};
