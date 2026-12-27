import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type DocumentNode,
  getOperationAST,
  getVariableValues,
  Kind,
  parse,
  validate,
  visit,
} from "graphql";
import { describe, expect, it } from "vitest";
import { signHranaJwt } from "../../src/worker/auth/hrana-jwt";
import { HRANA_ERROR_CODES } from "../../src/worker/errors";
import { createSchema, typeDefs } from "../../src/worker/graphql/schema";
import { STATUS_BY_CODE } from "../../src/worker/http";
import { HRANA_ENDPOINTS, VERSION_PATHS } from "../../src/worker/router";

const DOCUMENTS = [
  "README.md",
  "SPEC.md",
  "docs/graphql-api.md",
  "docs/protocol-compatibility.md",
  "docs/security-and-waf.md",
];

const read = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

/** Returns the fenced code blocks of a document in order. */
function codeBlocks(path: string): { language: string; code: string }[] {
  return [...read(path).matchAll(/^```(\w+)\n(.*?)^```$/gms)].map(([, language, code]) => ({
    language: language ?? "",
    code: code ?? "",
  }));
}

describe("docs/graphql-api.md", () => {
  const schema = createSchema();
  const blocks = codeBlocks("docs/graphql-api.md");
  const reference = blocks.filter(({ language }) => language === "graphql").at(-1);
  /** Every example with the variables that follow it, if there are any. */
  const examples = blocks
    .map((block, i) => ({ ...block, next: blocks[i + 1] }))
    .filter((block) => block.language === "graphql" && block.code !== reference?.code)
    .map(({ code, next }): [string, DocumentNode, Record<string, unknown> | null] => {
      const document = parse(code);
      const name = getOperationAST(document)?.name?.value ?? code;
      return [name, document, next?.language === "json" ? JSON.parse(next.code) : null];
    });

  it("contains the current schema", () => {
    const current = typeDefs.replaceAll(/^ {2}/gm, () => "").trim();
    expect(reference?.code.trim()).toBe(current);
  });

  it.each(examples)("has a valid example %s", (_name, document, variables) => {
    expect(validate(schema, document)).toEqual([]);
    if (variables === null) return;
    const definitions = getOperationAST(document)?.variableDefinitions ?? [];
    expect(getVariableValues(schema, definitions, variables).errors).toBeUndefined();
    const declared = definitions.map(({ variable }) => variable.name.value);
    expect(Object.keys(variables).sort()).toEqual(declared.sort());
  });

  it("has an example of every operation", () => {
    const used = new Set<string>();
    for (const [, document] of examples) {
      visit(document, {
        OperationDefinition({ selectionSet }) {
          for (const selection of selectionSet.selections) {
            if (selection.kind === Kind.FIELD) used.add(selection.name.value);
          }
        },
      });
    }
    const operations = [schema.getQueryType(), schema.getMutationType()].flatMap((type) =>
      Object.keys(type?.getFields() ?? {}),
    );
    expect([...used].sort()).toEqual(operations.sort());
  });
});

describe("docs/protocol-compatibility.md", () => {
  const rows = [
    ...read("docs/protocol-compatibility.md").matchAll(/^\| `([A-Z_]+)` \| (\d+|-) \|/gm),
  ].map(([, code, status]) => ({ code, status }));

  it("documents exactly the error codes of the server", () => {
    expect(rows.map(({ code }) => code).sort()).toEqual([...HRANA_ERROR_CODES].sort());
  });

  it("documents the HTTP status of every error that has one", () => {
    const documented = rows.filter(({ status }) => status !== "-" && status !== "500");
    const statuses = Object.fromEntries(
      documented.map(({ code, status }) => [code, Number(status)]),
    );
    expect(statuses).toEqual(STATUS_BY_CODE);
  });
});

describe("docs/security-and-waf.md", () => {
  it("allows every path of the server in the firewall rules", () => {
    const [allowed, , authorized] = codeBlocks("docs/security-and-waf.md")
      .filter(({ language }) => language === "txt")
      .map(({ code }) => code);
    for (const path of VERSION_PATHS) expect(allowed).toContain(`"${path}"`);
    for (const path of HRANA_ENDPOINTS.keys()) {
      expect(allowed).toContain(`"${path}"`);
      expect(authorized).toContain(`"${path}"`);
    }
    // A version check carries no API key and must never be subject to the second rule.
    for (const path of VERSION_PATHS) expect(authorized).not.toContain(`"${path}"`);
  });

  it("allows WebSocket URLs in the firewall rules", async () => {
    const [allowed, exact] = codeBlocks("docs/security-and-waf.md")
      .filter(({ language }) => language === "txt")
      .map(({ code }) => code);
    const claims = { jti: "t", db_uuid: crypto.randomUUID(), rw: false, iat: 1, exp: 2 };
    const path = `/${await signHranaJwt(claims, "x".repeat(32))}`;
    const [, prefix = "?"] =
      /starts_with\(http\.request\.uri\.path, "(\/ey[^"]+)"\)/.exec(allowed ?? "") ?? [];
    expect(path.startsWith(prefix)).toBe(true);
    const [, pattern = "?"] = /matches\s+r"([^"]+)"/.exec(exact ?? "") ?? [];
    expect(path).toMatch(new RegExp(pattern));
    expect(`/${claims.db_uuid}`).not.toMatch(new RegExp(pattern));
  });

  it("documents the default of every rate limit and its switch", () => {
    const json = read("wrangler.jsonc")
      .replaceAll(/^\s*\/\/.*$/gm, () => "")
      .replaceAll(/,(?=\s*[}\]])/g, () => "");
    const config = JSON.parse(json) as {
      ratelimits: { name: string; simple: { limit: number; period: number } }[];
      vars: Record<string, string>;
    };
    const guide = read("docs/security-and-waf.md");
    expect(config.ratelimits).toHaveLength(4);
    for (const { name, simple } of config.ratelimits) {
      const flag = name.replace("LIMITER", () => "LIMIT_ENABLED");
      expect(config.vars[flag]).toBe("true");
      expect(read(".dev.vars.example")).toContain(`${flag}=true\n`);
      expect(guide).toMatch(
        new RegExp(
          `\\| \`${name}\` \\|.*\\| ${simple.limit} per ${simple.period} seconds \\| \`${flag}\` \\|`,
        ),
      );
    }
  });
});

describe.each(DOCUMENTS)("%s", (path) => {
  const text = read(path);

  it("links only to files and headings that exist", () => {
    for (const [, target = ""] of text.matchAll(/\]\((?!https?:)([^)]+)\)/g)) {
      const [file, anchor] = target.split("#");
      const linked = file ? join(dirname(path), file) : path;
      expect(existsSync(linked), target).toBe(true);
      if (anchor === undefined) continue;
      const anchors = [...read(linked).matchAll(/^#+ (.+)$/gm)].map(([, heading = ""]) =>
        heading
          .toLowerCase()
          .replaceAll(/[^\w\- ]/g, () => "")
          .replaceAll(" ", () => "-"),
      );
      expect(anchors, target).toContain(anchor);
    }
  });

  it("mentions only package scripts that exist", () => {
    const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    // `pnpm deploy` is only mentioned to explain that it is not a script of this project.
    const known = new Set([...Object.keys(scripts), "install", "wrangler"]);
    for (const [, name = ""] of text.matchAll(/\bpnpm (?:run )?([a-z][\w:-]*)/g)) {
      expect(known).toContain(name);
    }
  });
});

describe("language", () => {
  const sources = readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter((path) => /\.(tsx?|css)$/.test(path))
    .map((path) => join("src", path));

  it("uses only Latin letters in source code and documentation", () => {
    const files = [...sources, ...DOCUMENTS, "index.html", "wrangler.jsonc", ".dev.vars.example"];
    const violations = files.flatMap((path) => {
      const [letters] = /[\p{L}--\p{Script=Latin}]+/v.exec(read(path)) ?? [];
      return letters === undefined ? [] : [`${path}: ${letters}`];
    });
    expect(sources.length).toBeGreaterThan(50);
    expect(violations).toEqual([]);
  });

  it("contains no unfinished work", () => {
    const unfinished = [...sources, ...DOCUMENTS].filter((path) =>
      /\b(TODO|FIXME|XXX)\b/.test(read(path)),
    );
    expect(unfinished).toEqual([]);
  });
});
