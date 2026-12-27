import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { sizeDelimitedDecodeStream } from "@bufbuild/protobuf/wire";
import { describe, expect, it } from "vitest";
import {
  CursorRespBodySchema,
  PipelineReqBodySchema,
  PipelineRespBodySchema,
} from "../../../src/worker/generated/hrana/http_pb";
import {
  type CursorEntry as CursorEntryMessage,
  CursorEntrySchema,
} from "../../../src/worker/generated/hrana/shared_pb";
import { ClientMsgSchema, ServerMsgSchema } from "../../../src/worker/generated/hrana/ws_pb";
import { getCodec, negotiateProtocol } from "../../../src/worker/hrana/codec";
import type { CursorEntry, PipelineResponse } from "../../../src/worker/hrana/protocol";
import { UNICODE_SAMPLES } from "../../support/hrana";
import { expectHranaError } from "../../support/hrana-error";

const json2 = getCodec("hrana2");
const json3 = getCodec("hrana3");
const protobuf = getCodec("hrana3-protobuf");
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const decodeText = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const BLOB = new Uint8Array([0, 255, 128, 7]);
const ROW: SqlStorageValue[] = [null, 5, -7, 2.5, 2 ** 60, "한 🌍", BLOB.buffer];

const RESPONSE: PipelineResponse = {
  baton: "b1",
  results: [
    {
      type: "ok",
      response: {
        type: "execute",
        result: {
          columns: ["열", "b"],
          rows: [ROW],
          affectedRowCount: 3,
          lastInsertRowid: 2n ** 62n,
        },
      },
    },
    {
      type: "ok",
      response: {
        type: "batch",
        result: {
          stepResults: [
            null,
            { columns: [], rows: [], affectedRowCount: 0, lastInsertRowid: null },
            null,
          ],
          stepErrors: [{ message: "실패", code: "SQLITE_ERROR" }, null, null],
        },
      },
    },
    { type: "ok", response: { type: "get_autocommit", isAutocommit: true } },
    { type: "error", error: { message: "m", code: "ARGS_INVALID" } },
    { type: "ok", response: { type: "close" } },
  ],
};

describe("negotiateProtocol", () => {
  it("picks the first supported protocol in the client's order", () => {
    expect(negotiateProtocol("hrana1, hrana3-protobuf, hrana2")).toBe("hrana3-protobuf");
    expect(negotiateProtocol("hrana2,hrana3")).toBe("hrana2");
    expect(negotiateProtocol("hrana1, toString")).toBeNull();
    expect(negotiateProtocol(null)).toBeNull();
  });
});

describe("JSON codec", () => {
  it("decodes every kind of value and request", () => {
    const body = {
      baton: "b0",
      requests: [
        {
          type: "execute",
          stmt: {
            sql: "SELECT ?",
            args: [
              { type: "null" },
              { type: "integer", value: "-9007199254740993" },
              { type: "float", value: 1.5 },
              { type: "text", value: "日本語" },
              { type: "blob", base64: "AP+ABw==" },
              { type: "blob", base64: "AP+ABw" },
            ],
            named_args: [{ name: "имя", value: { type: "text", value: "é" } }],
            want_rows: false,
          },
        },
        { type: "sequence", sql_id: 4, sql: null },
        { type: "store_sql", sql_id: -1, sql: "x" },
        { type: "close" },
      ],
    };
    expect(json2.decodePipelineRequest(encode(body))).toEqual({
      baton: "b0",
      requests: [
        {
          type: "execute",
          stmt: {
            source: { sql: "SELECT ?" },
            args: [
              { type: "null" },
              { type: "integer", value: -9007199254740993n },
              { type: "float", value: 1.5 },
              { type: "text", value: "日本語" },
              { type: "blob", value: BLOB },
              { type: "blob", value: BLOB },
            ],
            namedArgs: [{ name: "имя", value: { type: "text", value: "é" } }],
            wantRows: false,
          },
        },
        { type: "sequence", source: { sqlId: 4 } },
        { type: "store_sql", sqlId: -1, sql: "x" },
        { type: "close" },
      ],
    });
  });

  it("copies blobs out of the shared Buffer pool", () => {
    const { requests } = json3.decodePipelineRequest(
      encode({
        requests: [
          { type: "execute", stmt: { sql: "?", args: [{ type: "blob", base64: "AA==" }] } },
        ],
      }),
    );
    const [request] = requests;
    const arg = request?.type === "execute" ? request.stmt.args[0] : undefined;
    expect(arg?.type === "blob" && arg.value.buffer.byteLength).toBe(1);
  });

  it("encodes pipeline responses", () => {
    expect(JSON.parse(json3.encodePipelineResponse(RESPONSE) as string)).toEqual({
      baton: "b1",
      base_url: null,
      results: [
        {
          type: "ok",
          response: {
            type: "execute",
            result: {
              cols: [
                { name: "열", decltype: null },
                { name: "b", decltype: null },
              ],
              rows: [
                [
                  { type: "null" },
                  { type: "integer", value: "5" },
                  { type: "integer", value: "-7" },
                  { type: "float", value: 2.5 },
                  { type: "float", value: 2 ** 60 },
                  { type: "text", value: "한 🌍" },
                  { type: "blob", base64: "AP+ABw==" },
                ],
              ],
              affected_row_count: 3,
              last_insert_rowid: "4611686018427387904",
            },
          },
        },
        {
          type: "ok",
          response: {
            type: "batch",
            result: {
              step_results: [
                null,
                { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null },
                null,
              ],
              step_errors: [{ message: "실패", code: "SQLITE_ERROR" }, null, null],
            },
          },
        },
        { type: "ok", response: { type: "get_autocommit", is_autocommit: true } },
        { type: "error", error: { message: "m", code: "ARGS_INVALID" } },
        { type: "ok", response: { type: "close" } },
      ],
    });
  });

  it("encodes cursors as one JSON value per line", () => {
    const entries: CursorEntry[] = [
      { type: "step_begin", step: 0, columns: ["a"] },
      { type: "row", row: ["줄\n바꿈"] },
      { type: "step_end", affectedRowCount: 1, lastInsertRowid: 9n },
      { type: "step_error", step: 1, error: { message: "m", code: "c" } },
      { type: "error", error: { message: "m", code: "c" } },
    ];
    const lines = [json3.encodeCursorHeader("b"), ...entries.map(json3.encodeCursorEntry)];
    expect(lines.map(decodeText).every((line) => line.indexOf("\n") === line.length - 1)).toBe(
      true,
    );
    expect(lines.map((line) => JSON.parse(decodeText(line)))).toEqual([
      { baton: "b", base_url: null },
      { type: "step_begin", step: 0, cols: [{ name: "a", decltype: null }] },
      { type: "row", row: [{ type: "text", value: "줄\n바꿈" }] },
      { type: "step_end", affected_row_count: 1, last_insert_rowid: "9" },
      { type: "step_error", step: 1, error: { message: "m", code: "c" } },
      { type: "error", error: { message: "m", code: "c" } },
    ]);
  });

  it.each([Infinity, -Infinity])("refuses to encode %d as null", async (value) => {
    await expectHranaError(
      () => json3.encodeCursorEntry({ type: "row", row: [value] }),
      "FLOAT_NOT_FINITE",
    );
  });

  it("decodes and encodes WebSocket messages", () => {
    const decode = (message: object) => json3.decodeClientMessage(JSON.stringify(message));
    expect(decode({ type: "hello", jwt: null })).toEqual({ type: "hello", jwt: null });
    expect(
      decode({
        type: "request",
        request_id: 3,
        request: { type: "fetch_cursor", cursor_id: 1, max_count: 10 },
      }),
    ).toEqual({
      type: "request",
      requestId: 3,
      request: { type: "fetch_cursor", cursorId: 1, maxCount: 10 },
    });
    const reply = json3.encodeServerMessage({
      type: "response_ok",
      requestId: 3,
      response: { type: "fetch_cursor", entries: [{ type: "row", row: [1] }], done: true },
    });
    expect(JSON.parse(reply as string)).toEqual({
      type: "response_ok",
      request_id: 3,
      response: {
        type: "fetch_cursor",
        entries: [{ type: "row", row: [{ type: "integer", value: "1" }] }],
        done: true,
      },
    });
  });

  it.each<[string, unknown]>([
    ["a body that is not an object", []],
    ["an unknown request type", { requests: [{ type: "nope" }] }],
    ["neither sql nor sql_id", { requests: [{ type: "sequence" }] }],
    ["both sql and sql_id", { requests: [{ type: "sequence", sql: "", sql_id: 1 }] }],
    ["an integer sent as a number", request({ type: "integer", value: 5 })],
    ["an integer that is not decimal", request({ type: "integer", value: "0x10" })],
    ["an integer with too many digits", request({ type: "integer", value: "1".repeat(30) })],
    ["an unknown value type", request({ type: "constructor" })],
    ["a fractional sql_id", { requests: [{ type: "close_sql", sql_id: 1.5 }] }],
    ["a deeply nested condition", conditionRequest(101)],
  ])("rejects %s", async (_label, body) => {
    await expectHranaError(() => json3.decodePipelineRequest(encode(body)), "PROTOCOL_ERROR");
  });

  it.each<[string, Uint8Array]>([
    ["AP+ABw", BLOB],
    ["AP+ABw=", BLOB],
    ["AP+ABw==", BLOB],
    ["", new Uint8Array()],
  ])("decodes the Base64 data %j with or without padding", (base64, value) => {
    const arg = { type: "blob", base64 };
    const body = encode({ requests: [{ type: "execute", stmt: { sql: "", args: [arg] } }] });
    expect(json3.decodePipelineRequest(body).requests).toMatchObject([
      { stmt: { args: [{ type: "blob", value }] } },
    ]);
  });

  it.each([
    { type: "blob", base64: "AP+ABw===" },
    { type: "blob", base64: "AP+A Bw" },
    { type: "blob", base64: "AP=ABw" },
    { type: "blob", base64: "AP+한ABw" },
    { type: "blob", base64: "A" },
  ])("rejects the malformed Base64 data of %j", async (arg) => {
    const body = encode({ requests: [{ type: "execute", stmt: { sql: "", args: [arg] } }] });
    await expectHranaError(() => json3.decodePipelineRequest(body), "PROTOCOL_ERROR");
  });

  it("rejects numbers that are too large for a float instead of storing infinity", async () => {
    for (const number of ["1e999", "-1e999"]) {
      const body = `{"requests":[{"type":"execute","stmt":{"sql":"","args":[{"type":"float","value":${number}}]}}]}`;
      await expectHranaError(
        () => json3.decodePipelineRequest(new TextEncoder().encode(body)),
        "PROTOCOL_ERROR",
      );
    }
  });

  it("rejects invalid JSON, invalid UTF-8 and binary frames", async () => {
    const decode = (bytes: Uint8Array) => () => json3.decodePipelineRequest(bytes);
    await expectHranaError(decode(new TextEncoder().encode("{")), "PROTOCOL_ERROR");
    await expectHranaError(decode(new Uint8Array([0x22, 0xff, 0x22])), "PROTOCOL_ERROR");
    await expectHranaError(() => json3.decodeClientMessage(new ArrayBuffer(1)), "PROTOCOL_ERROR");
  });

  it("rejects Hrana 3 structures in Hrana 2", async () => {
    const autocommit = { requests: [{ type: "get_autocommit" }] };
    expect(json3.decodePipelineRequest(encode(autocommit)).requests).toHaveLength(1);
    await expectHranaError(() => json2.decodePipelineRequest(encode(autocommit)), "PROTOCOL_ERROR");
    const cursor = {
      type: "request",
      request_id: 1,
      request: { type: "close_cursor", cursor_id: 1 },
    };
    await expectHranaError(
      () => json2.decodeClientMessage(JSON.stringify(cursor)),
      "PROTOCOL_ERROR",
    );
  });
});

function request(value: object) {
  return { requests: [{ type: "execute", stmt: { sql: "?", args: [value] } }] };
}

function conditionRequest(depth: number) {
  let condition: object = { type: "is_autocommit" };
  for (let i = 1; i < depth; i++) condition = { type: "not", cond: condition };
  return { requests: [{ type: "batch", batch: { steps: [{ condition, stmt: { sql: "" } }] } }] };
}

describe("Protobuf codec", () => {
  it("decodes pipeline requests", () => {
    const message = create(PipelineReqBodySchema, {
      baton: "b0",
      requests: [
        {
          request: {
            case: "batch",
            value: {
              batch: {
                steps: [
                  {
                    condition: {
                      cond: {
                        case: "and",
                        value: {
                          conds: [
                            { cond: { case: "stepOk", value: 2 } },
                            { cond: { case: "isAutocommit", value: {} } },
                          ],
                        },
                      },
                    },
                    stmt: {
                      sqlId: 7,
                      args: [
                        { value: { case: "integer", value: -(2n ** 63n) } },
                        { value: { case: "float", value: Infinity } },
                        { value: { case: "blob", value: BLOB } },
                        { value: { case: "null", value: {} } },
                      ],
                      namedArgs: [{ name: "名", value: { value: { case: "text", value: "🌍" } } }],
                    },
                  },
                ],
              },
            },
          },
        },
        { request: { case: "storeSql", value: { sqlId: 1, sql: "x" } } },
      ],
    });
    expect(protobuf.decodePipelineRequest(toBinary(PipelineReqBodySchema, message))).toEqual({
      baton: "b0",
      requests: [
        {
          type: "batch",
          batch: {
            steps: [
              {
                condition: {
                  type: "and",
                  conds: [{ type: "ok", step: 2 }, { type: "is_autocommit" }],
                },
                stmt: {
                  source: { sqlId: 7 },
                  args: [
                    { type: "integer", value: -(2n ** 63n) },
                    { type: "float", value: Infinity },
                    { type: "blob", value: BLOB },
                    { type: "null" },
                  ],
                  namedArgs: [{ name: "名", value: { type: "text", value: "🌍" } }],
                  wantRows: true,
                },
              },
            ],
          },
        },
        { type: "store_sql", sqlId: 1, sql: "x" },
      ],
    });
  });

  it("encodes pipeline responses", () => {
    const bytes = protobuf.encodePipelineResponse(RESPONSE) as Uint8Array;
    const { baton, results } = fromBinary(PipelineRespBodySchema, bytes);
    expect(baton).toBe("b1");
    expect(results.map(({ result }) => result.case)).toEqual(["ok", "ok", "ok", "error", "ok"]);

    const [execute, batch] = results.map(({ result }) =>
      result.case === "ok" ? result.value.response : undefined,
    );
    const result = execute?.case === "execute" ? execute.value.result : undefined;
    expect(result?.cols.map(({ name, decltype }) => [name, decltype])).toEqual([
      ["열", undefined],
      ["b", undefined],
    ]);
    expect(result?.rows[0]?.values.map(({ value }) => value.case)).toEqual([
      "null",
      "integer",
      "integer",
      "float",
      "float",
      "text",
      "blob",
    ]);
    expect(result?.rows[0]?.values[2]?.value.value).toBe(-7n);
    expect(result?.rows[0]?.values[6]?.value.value).toEqual(BLOB);
    expect([result?.affectedRowCount, result?.lastInsertRowid]).toEqual([3n, 2n ** 62n]);

    const steps = batch?.case === "batch" ? batch.value.result : undefined;
    expect(Object.keys(steps?.stepResults ?? {})).toEqual(["1"]);
    expect(steps?.stepErrors[0]?.message).toBe("실패");
  });

  it("frames cursor items with their length", async () => {
    // A row of more than 127 bytes needs a length prefix of two bytes.
    const long = "긴 글 ".repeat(100);
    const entries: CursorEntry[] = [
      { type: "step_begin", step: 0, columns: ["a"] },
      { type: "row", row: [long] },
      { type: "row", row: [Infinity] },
      { type: "step_end", affectedRowCount: 0, lastInsertRowid: null },
    ];
    const header = protobuf.encodeCursorHeader("b");
    expect(header[0]).toBe(header.length - 1);
    expect(fromBinary(CursorRespBodySchema, header.subarray(1)).baton).toBe("b");

    async function* chunks() {
      for (const entry of entries) yield protobuf.encodeCursorEntry(entry);
    }
    const decoded: CursorEntryMessage["entry"][] = [];
    for await (const { entry } of sizeDelimitedDecodeStream(CursorEntrySchema, chunks())) {
      decoded.push(entry);
    }
    expect(decoded.map((entry) => entry.case)).toEqual(["stepBegin", "row", "row", "stepEnd"]);
    const values = decoded.map((entry) =>
      entry.case === "row" ? entry.value.values[0]?.value.value : null,
    );
    expect(values.slice(1, 3)).toEqual([long, Infinity]);
  });

  it("decodes and encodes WebSocket messages", () => {
    const hello = create(ClientMsgSchema, { msg: { case: "hello", value: { jwt: "j" } } });
    const { buffer } = toBinary(ClientMsgSchema, hello).slice();
    expect(protobuf.decodeClientMessage(buffer)).toEqual({ type: "hello", jwt: "j" });

    const reply = protobuf.encodeServerMessage({
      type: "response_error",
      requestId: -4,
      error: { message: "m", code: "c" },
    });
    const { msg } = fromBinary(ServerMsgSchema, reply as Uint8Array);
    expect(msg.case === "responseError" && msg.value.requestId).toBe(-4);
  });

  it("rejects malformed messages and text frames", async () => {
    await expectHranaError(
      () => protobuf.decodePipelineRequest(new Uint8Array([0xff])),
      "PROTOCOL_ERROR",
    );
    await expectHranaError(() => protobuf.decodeClientMessage("{}"), "PROTOCOL_ERROR");
    await expectHranaError(
      () => protobuf.decodeClientMessage(new ArrayBuffer(0)),
      "PROTOCOL_ERROR",
    );
  });
});

describe("Unicode text", () => {
  it.each(UNICODE_SAMPLES)("survives the JSON and Protobuf encodings: %j", (sample) => {
    const entry: CursorEntry = { type: "row", row: [sample] };
    const line = JSON.parse(decodeText(json3.encodeCursorEntry(entry)));
    expect(line.row[0].value).toBe(sample);

    const message = create(ClientMsgSchema, { msg: { case: "hello", value: { jwt: sample } } });
    const { buffer } = toBinary(ClientMsgSchema, message).slice();
    expect(protobuf.decodeClientMessage(buffer)).toEqual({ type: "hello", jwt: sample });
  });
});
