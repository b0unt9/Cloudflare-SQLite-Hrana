import { describe, expect, it } from "vitest";
import { tokenize as generateTokens, type TokenKind, unquote } from "../../../src/worker/sql/lexer";

const tokenize = (sql: string) => [...generateTokens(sql)];

/** Tokens other than whitespace, as `[kind, text]` pairs. */
const lex = (sql: string) =>
  tokenize(sql)
    .filter((token) => token.kind !== "space")
    .map((token) => [token.kind, token.text]);

describe("tokenize", () => {
  it.each<[string, TokenKind]>([
    ["'it''s'", "string"],
    ["'안녕; -- 🌍 مرحبا'", "string"],
    ['"a""b"', "quoted"],
    ["`a``b`", "quoted"],
    ["[a;'b]", "quoted"],
    ['"표 🌍"', "quoted"],
    ["таблица", "word"],
    ["用户_1$", "word"],
    ["é", "word"],
    ["👩‍👩‍👧", "word"],
    ["x'0aFF'", "blob"],
    ["X''", "blob"],
    ["1_000.5e-3", "number"],
    [".5", "number"],
    ["0xFF", "number"],
    ["?", "variable"],
    ["?12", "variable"],
    [":имя", "variable"],
    ["@名前", "variable"],
    ["$ns::name(a;b)", "variable"],
    ["-- 注释; '", "comment"],
    ["/* تعليق ; ' */", "comment"],
    ["/* open", "comment"],
    ["->>", "punct"],
    ["'open", "illegal"],
    ["'even''''", "illegal"],
    ["[open", "illegal"],
    ["x'abc'", "illegal"],
    ["x'zz'", "illegal"],
    ["12ab", "illegal"],
    ["\v", "illegal"],
    ["!", "illegal"],
    [":", "illegal"],
  ])("reads %j as a single %s token", (sql, kind) => {
    expect(tokenize(sql).map((token) => [token.kind, token.text])).toEqual([[kind, sql]]);
  });

  it("covers the input without gaps", () => {
    const sql = "SELECT\t'é''',\f:a/**/+x'00'--c\n;[한]\v 🌍 \v!\uFEFF1";
    const tokens = tokenize(sql);
    expect(tokens.map((token) => token.text).join("")).toBe(sql);
    let offset = 0;
    for (const token of tokens) {
      expect(token.start).toBe(offset);
      offset += token.text.length;
    }
  });

  it("does not close a block comment with the characters that open it", () => {
    expect(lex("/*/ DELETE */ 1")).toEqual([
      ["comment", "/*/ DELETE */"],
      ["number", "1"],
    ]);
  });

  it("reads a comment opener at the end of the input as two operators", () => {
    expect(lex("/*")).toEqual([
      ["punct", "/"],
      ["punct", "*"],
    ]);
  });

  it("treats only the characters that SQLite does as whitespace", () => {
    expect(tokenize(" \t\n\f\r").map((token) => token.kind)).toEqual(["space"]);
    expect(tokenize(" \v").map((token) => token.kind)).toEqual(["space"]);
    expect(lex("a\u00a0b")).toEqual([["word", "a\u00a0b"]]);
    expect(lex("\uFEFFa")).toEqual([["word", "a"]]);
    expect(lex("a\uFEFFb")).toEqual([["word", "a\uFEFFb"]]);
  });

  it("folds only ASCII letters in keywords", () => {
    expect(tokenize("select")[0]?.keyword).toBe("SELECT");
    expect(tokenize("inſert")[0]?.keyword).not.toBe("INSERT");
  });

  it("removes quotes from names", () => {
    const names = ['"a""b"', "`c``d`", "[e]", "'한''글'", "plain"].map((sql) => {
      const [token] = tokenize(sql);
      return token && unquote(token);
    });
    expect(names).toEqual(['a"b', "c`d", "e", "한'글", "plain"]);
  });
});
