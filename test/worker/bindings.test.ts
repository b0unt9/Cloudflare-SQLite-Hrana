import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { PipelineReqBodySchema } from "../../src/worker/generated/hrana/http_pb";

describe("worker runtime bindings", () => {
  it("executes a query against the D1 metadata binding", async () => {
    expect(await env.METADATA_DB.prepare("SELECT 1 AS one").first("one")).toBe(1);
  });

  it("backs HranaDurableObject with SQLite storage", async () => {
    const stub = env.HRANA_DO.getByName("smoke");
    const text = await runInDurableObject(stub, (_instance, state) => {
      return state.storage.sql.exec("SELECT ? AS value", "안녕 🌍 مرحبا").one().value;
    });
    expect(text).toBe("안녕 🌍 مرحبا");
  });
});

describe("generated Hrana 3 Protobuf modules", () => {
  it("round-trips a pipeline request with integer and multilingual text arguments", () => {
    const body = create(PipelineReqBodySchema, {
      baton: "baton-1",
      requests: [
        {
          request: {
            case: "execute",
            value: {
              stmt: {
                sql: "SELECT ?, ?",
                args: [
                  { value: { case: "integer", value: -5n } },
                  { value: { case: "text", value: "日本語" } },
                ],
              },
            },
          },
        },
      ],
    });
    const decoded = fromBinary(PipelineReqBodySchema, toBinary(PipelineReqBodySchema, body));
    expect(decoded).toEqual(body);
  });
});
