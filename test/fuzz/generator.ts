import type { Random } from "./random";

/** Schema that every fuzzed statement runs against. */
export const SCHEMA = [
  "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE, val)",
  'CREATE TABLE "표 🌍" (k TEXT, v)',
  "CREATE INDEX idx_val ON t (val)",
  "CREATE VIEW vw AS SELECT id, name FROM t",
  "CREATE TRIGGER trg AFTER DELETE ON t WHEN old.id = 3 BEGIN UPDATE t SET val = 0; END",
  "INSERT INTO t VALUES (1, 'one', 1), (2, 'два', 2.5), (3, '三 🌍', NULL)",
  "INSERT INTO \"표 🌍\" VALUES ('مفتاح', x'00ff'), ('키', 'é')",
];

const UNICODE_NAMES = [
  "한국어",
  "日本語",
  "中文",
  "مرحبا",
  "שלום",
  "Привет",
  "e\u0301",
  "🌍",
  "👩‍👩‍👧",
];
const UNICODE = [...UNICODE_NAMES, "\u200d", "ſ", "ı", "\u00a0", "\u2028"];

const LITERALS = [
  ...["0", "1", "2", "-7", "3.5", "1e3", "0x1F", "1_0", "NULL", "''", "'a'", "'it''s'"],
  ...["x'00ff'", "'; DELETE FROM t; --'", "'/*'", "'*/'", "'--'", "'한국어; 🌍'", "'مرحبا'"],
  ...["'שלום'", "'e\u0301'", "'👩‍👩‍👧'"],
];

/** Noise that SQLite skips at token boundaries, which keeps the mutated SQL executable. */
const BENIGN_NOISE = [
  ...[" ", "\t", "\n", "\f", "\r", " \v", "\uFEFF ", "/**/", "/* ; */", "/* ' */", "/*/ x */"],
  ...["/* 한 🌍 */", "-- ;\n", "-- '\n", "--\n"],
];
const HOSTILE_NOISE = [
  ...[";", ";;", "''", "'", '"', "`", "[", "]", "(", ")", ",", "=", "/*", "*/", "--", "\\"],
  ...["\v", "\0", "\uFEFF", "\x7f", "\x1b", "x'0'", "#1", ":param", "?1", "?", "@x"],
  ...["$a::b(c;d)", "; DELETE FROM t;", "; DELETE FROM t; --", "*/ DELETE FROM t /*"],
  "' ; DROP TABLE t ; '",
];

const WORDS = [
  ...["SELECT", "VALUES", "WITH", "RECURSIVE", "AS", "FROM", "WHERE", "INSERT", "INTO", "UPDATE"],
  ...["SET", "DELETE", "REPLACE", "CREATE", "TABLE", "TRIGGER", "BEGIN", "END", "DROP", "ALTER"],
  ...["PRAGMA", "EXPLAIN", "QUERY", "PLAN", "OR", "IGNORE", "ANALYZE", "REINDEX", "VACUUM"],
  ...["COMMIT", "SAVEPOINT", "UNION", "ALL", "NOT", "EXISTS", "RETURNING", "CASE", "WHEN", "THEN"],
  ...["t", "vw", "id", "name", "val", "idx_val", '"표 🌍"', "[t]", "`t`", "count(*)", "*"],
  ...["pragma_optimize", "'pragma_optimize'", "pragma_table_info", "table_info", "optimize"],
  "schema_version",
];
const PUNCTUATION = [
  ...[
    "(",
    ")",
    ",",
    ";",
    ".",
    "=",
    "+",
    "-",
    "*",
    "/",
    "||",
    "->",
    "->>",
    "<",
    ">",
    "!=",
    "~",
    "&",
  ],
];

/** Openings that let random tokens get past the first token of a statement. */
const OPENINGS = [
  ...["SELECT ", "SELECT 1;", "DELETE FROM t ", "INSERT INTO t ", "DROP TABLE t;", "EXPLAIN "],
  "WITH c AS (SELECT 1) ",
];

/** Generates SQL in which every space marks a token boundary. */
type Production = (r: Random) => string;

const oneOf =
  (...productions: Production[]): Production =>
  (r) =>
    r.pick(productions)(r);

const literal: Production = (r) => r.pick(LITERALS);
const column: Production = (r) =>
  r.pick(["id", "name", "val", "t . id", '"name"', "[val]", "`id`"]);
const table: Production = (r) => r.pick(["t", "main . t", '"t"', "[t]", "`t`", "'t'"]);
const newId: Production = (r) => String(100 + r.int(1000));

const expression = oneOf(
  literal,
  literal,
  column,
  (r) => `${column(r)} || ${literal(r)}`,
  (r) => `( ${literal(r)} + ${column(r)} )`,
  (r) => `CASE WHEN ${column(r)} THEN ${literal(r)} ELSE ${literal(r)} END`,
  (r) => `replace ( ${column(r)} , ${literal(r)} , ${literal(r)} )`,
  (r) => `( SELECT max ( id ) FROM ${table(r)} )`,
);

const condition = oneOf(
  (r) => `${column(r)} = ${literal(r)}`,
  (r) => `id IN ( 1 , ${literal(r)} )`,
  (r) => `id > ${r.int(4)}`,
  () => "1",
  (r) => `EXISTS ( SELECT 1 FROM ${table(r)} )`,
);

const select = oneOf(
  (r) =>
    `SELECT ${expression(r)} , ${expression(r)} FROM ${table(r)} WHERE ${condition(r)} ORDER BY id`,
  () => "SELECT * FROM t ORDER BY id",
  (r) => `SELECT ${literal(r)} AS ${r.pick(UNICODE_NAMES)}`,
  () => 'SELECT k , v FROM "표 🌍" ORDER BY rowid',
  (r) => `SELECT name FROM vw WHERE id > ${r.int(4)} ORDER BY id`,
  (r) => `SELECT ${literal(r)} UNION ALL SELECT ${literal(r)}`,
  (r) => `VALUES ( ${literal(r)} , ${literal(r)} ) , ( 1 , 2 )`,
  (r) => `SELECT name FROM pragma_table_info ( ${r.pick(["'t'", '"t"'])} )`,
);

const withClause = oneOf(
  (r) => `WITH c AS ( ${select(r)} )`,
  (r) => `WITH c ( a ) AS ( SELECT ${literal(r)} ) , d AS NOT MATERIALIZED ( SELECT ')' )`,
  // Two bounds, because a mutation that disables one of them must not make the query endless.
  () => "WITH RECURSIVE c ( n ) AS ( SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 5 LIMIT 9 )",
);

const CONFLICT_ACTIONS = ["IGNORE", "REPLACE", "ABORT", "FAIL", "ROLLBACK"];
const insert = oneOf(
  (r) => `INSERT INTO ${table(r)} VALUES ( ${newId(r)} , ${literal(r)} , ${literal(r)} )`,
  (r) =>
    `INSERT OR ${r.pick(CONFLICT_ACTIONS)} INTO t ( id , val ) VALUES ( ${r.pick(["1", newId(r)])} , ${literal(r)} )`,
  (r) => `REPLACE INTO t ( id , name ) VALUES ( 1 , ${literal(r)} )`,
  (r) => `INSERT INTO "표 🌍" SELECT name , val FROM t WHERE ${condition(r)}`,
  (r) => `INSERT INTO t ( id ) VALUES ( ${newId(r)} ) RETURNING id , name`,
  (r) =>
    `INSERT INTO t ( id , name ) VALUES ( 1 , 'z' ) ON CONFLICT ( id ) DO UPDATE SET val = ${literal(r)}`,
);
const update: Production = (r) =>
  `UPDATE ${r.pick(["", "OR IGNORE ", "OR ROLLBACK "])}t SET val = ${expression(r)} WHERE ${condition(r)}`;
const remove: Production = (r) => `DELETE FROM ${table(r)} WHERE ${condition(r)}`;
const dml = oneOf(insert, insert, update, remove);

const ddl = oneOf(
  (r) =>
    `CREATE TABLE ${r.pick(["n1", '"새 표"', "таблица"])} ( a , b UNIQUE${r.pick(["", " ON CONFLICT ROLLBACK", " ON CONFLICT IGNORE"])} )`,
  () => "CREATE TABLE copy AS SELECT * FROM t",
  () => "CREATE INDEX idx_name ON t ( name , val )",
  (r) =>
    `CREATE TRIGGER trg2 AFTER INSERT ON t BEGIN ${dml(r)} ; SELECT CASE WHEN 1 THEN 2 END ; END`,
  (r) =>
    `CREATE TRIGGER begin AFTER UPDATE ON t WHEN 1 BEGIN SELECT RAISE ( ${r.pick(["IGNORE", "ABORT , 'no'", "ROLLBACK , 'no'"])} ) ; END`,
  () => "CREATE VIEW vw2 AS SELECT 1",
  () => "DROP TABLE t",
  () => "DROP VIEW vw",
  () => "ALTER TABLE t ADD COLUMN extra",
  () => 'ALTER TABLE "표 🌍" RENAME TO renamed',
  () => "ANALYZE",
  () => "REINDEX",
);

const pragma: Production = (r) =>
  r.pick([
    "PRAGMA table_info ( t )",
    "PRAGMA main . index_list ( 't' )",
    "PRAGMA table_list",
    "PRAGMA table_xinfo = t",
    "PRAGMA schema_version",
    "PRAGMA schema_version ( 9 )",
    "PRAGMA user_version = 9",
    "PRAGMA optimize",
    "PRAGMA data_version",
    "SELECT * FROM pragma_optimize",
    "SELECT * FROM 'pragma_optimize'",
    'SELECT * FROM main . "pragma_optimize"',
    "SELECT 1 WHERE 1 IN pragma_optimize",
  ]);

const transaction: Production = (r) =>
  r.pick(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT a", "RELEASE a", "ROLLBACK TO a"]);

const statement = oneOf(
  select,
  select,
  select,
  (r) => `${withClause(r)} SELECT * FROM c`,
  (r) => `${withClause(r)} ${dml(r)}`,
  dml,
  dml,
  ddl,
  pragma,
  transaction,
  (r) => `EXPLAIN ${r.pick(["", "QUERY PLAN "])}${oneOf(select, dml, ddl)(r)}`,
);

function insertAt(sql: string, index: number, text: string): string {
  return sql.slice(0, index) + text + sql.slice(index);
}

/** Returns the offset of a random token boundary. */
function boundary(r: Random, sql: string): number {
  const spaces = [...sql.matchAll(/ /g)].map((match) => match.index);
  return spaces.length === 0 ? 0 : r.pick(spaces);
}

function mutate(r: Random, sql: string): string {
  const roll = r.next();
  if (roll < 0.55) return insertAt(sql, boundary(r, sql), r.pick(BENIGN_NOISE));
  if (roll < 0.7) {
    return sql.replace(/[a-z]+/gi, (word) => (r.chance(0.5) ? word.toLowerCase() : word));
  }
  if (roll < 0.82) return insertAt(sql, boundary(r, sql), r.pick(HOSTILE_NOISE));
  if (roll < 0.9) {
    return insertAt(sql, r.int(sql.length + 1), r.pick([...HOSTILE_NOISE, ...UNICODE]));
  }
  const index = r.int(sql.length);
  return sql.slice(0, index) + sql.slice(index + 1);
}

/** Generates one to three statements from templates, then applies adversarial mutations. */
function grammarGuided(r: Random): string {
  const statements = Array.from({ length: r.pick([1, 1, 1, 2, 2, 3]) }, () => statement(r));
  let sql = statements.join(r.pick([";", " ; ", ";\n", ";;"]));
  if (r.chance(0.3)) sql += r.pick([";", " ;", "; -- 끝", " /* open", ";;"]);
  for (let i = r.pick([0, 0, 1, 1, 2, 4]); i > 0; i--) sql = mutate(r, sql);
  return sql;
}

/** Concatenates unrelated tokens, delimiters, control characters and Unicode text. */
function randomTokens(r: Random): string {
  const pools = [WORDS, WORDS, WORDS, LITERALS, PUNCTUATION, UNICODE, HOSTILE_NOISE, BENIGN_NOISE];
  let sql = r.chance(0.5) ? r.pick(OPENINGS) : "";
  for (let i = 1 + r.int(8); i > 0; i--) sql += r.pick(r.pick(pools)) + r.pick([" ", " ", " ", ""]);
  return sql;
}

/** Generates the SQL text of one fuzz case: half random tokens, half mutated valid SQL. */
export function generateSql(r: Random): string {
  return r.chance(0.5) ? randomTokens(r) : grammarGuided(r);
}
