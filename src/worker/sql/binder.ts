import { HranaError } from "../errors";
import type { HranaNamedArg, HranaValue } from "../hrana/value";
import type { SqlStatement } from "./statement";

/** A statement whose parameters are ready for `ctx.storage.sql.exec(sql, ...params)`. */
export interface BoundStatement {
  readonly sql: string;
  readonly params: SqlStorageValue[];
}

/** Highest parameter number that SQLite accepts (`SQLITE_MAX_VARIABLE_NUMBER`). */
const MAX_PARAMETER_NUMBER = 32766;

function toSqlStorageValue(value: HranaValue): SqlStorageValue {
  switch (value.type) {
    case "null":
      return null;
    case "integer": {
      const number = Number(value.value);
      if (!Number.isSafeInteger(number)) {
        throw new HranaError(
          "INTEGER_OVERFLOW",
          `Integer argument ${value.value} is outside the supported 53-bit range`,
        );
      }
      return number;
    }
    case "blob":
      // Copying yields a plain ArrayBuffer that holds exactly the bytes of the view.
      return new Uint8Array(value.value).buffer;
    default:
      return value.value;
  }
}

/**
 * Returns the SQL expression that reads a bound parameter.
 *
 * `workerd` binds every JavaScript number as `REAL`, which would make `5 / 2` evaluate to `2.5`, so
 * integers need a cast. The cast alone would give the expression `INTEGER` affinity and change the
 * result of comparisons with `TEXT` columns. A function result has no affinity, like a parameter.
 */
function parameterExpression(index: number, value: HranaValue): string {
  return value.type === "integer" ? `ifnull(CAST(?${index} AS INTEGER),0)` : `?${index}`;
}

/** Resolves named parameters and records which arguments were used. */
class NamedArgs {
  readonly #values = new Map<string, HranaValue>();
  readonly #unused = new Set<string>();

  constructor(args: readonly HranaNamedArg[]) {
    for (const { name, value } of args) {
      if (this.#values.has(name)) {
        throw new HranaError("ARGS_INVALID", `Named argument "${name}" is specified twice`);
      }
      this.#values.set(name, value);
      this.#unused.add(name);
    }
  }

  /** Finds the value of a parameter by its exact name, or else by its name without the prefix. */
  resolve(parameter: string): HranaValue {
    const key = [parameter, parameter.slice(1)].find((name) => this.#values.has(name));
    const value = key === undefined ? undefined : this.#values.get(key);
    if (key === undefined || value === undefined) {
      throw new HranaError("ARGS_INVALID", `Missing argument for parameter ${parameter}`);
    }
    this.#unused.delete(key);
    return value;
  }

  assertAllUsed(): void {
    const [name] = this.#unused;
    if (name !== undefined) {
      throw new HranaError("ARGS_INVALID", `Named argument "${name}" matches no parameter`);
    }
  }
}

/**
 * Binds Hrana arguments to the parameters of a statement.
 *
 * Named arguments fill the `:name`, `@name` and `$name` parameters. Positional arguments fill the
 * remaining `?` and `?NNN` parameters, which SQLite's rules number independently of the named ones:
 * `?` takes the number after the highest one so far. As in SQLite, `?2` alone expects two arguments.
 *
 * Every parameter is rewritten to a dense `?N` form, in which repeated parameters share one value.
 *
 * @param statement - Statement to bind.
 * @param args - Positional arguments.
 * @param namedArgs - Named arguments. The prefix of their names is optional.
 * @returns The rewritten SQL and the values to bind.
 * @throws {@link HranaError} `ARGS_INVALID` if an argument is missing, unused or duplicated, or
 * `INTEGER_OVERFLOW` if an integer is outside the 53-bit range.
 *
 * @example
 * ```ts
 * const [statement] = splitStatements("SELECT :a, ?, :a");
 * bindParameters(statement, [{ type: "text", value: "x" }], [{ name: "a", value: { type: "null" } }]);
 * // { sql: "SELECT ?1, ?2, ?1", params: [null, "x"] }
 * ```
 */
export function bindParameters(
  statement: SqlStatement,
  args: readonly HranaValue[],
  namedArgs: readonly HranaNamedArg[],
): BoundStatement {
  const named = new NamedArgs(namedArgs);
  const params: SqlStorageValue[] = [];
  const expressions = new Map<string, string>();
  let highestNumber = 0;
  let sql = "";
  let copiedUntil = 0;

  for (const token of statement.tokens) {
    // SQLite reserves `#NNN` for internal use and reports a syntax error for it.
    if (token.kind !== "variable" || token.text.startsWith("#")) continue;

    let key = token.text;
    let value: HranaValue | undefined;
    if (token.text.startsWith("?")) {
      const number = token.text === "?" ? highestNumber + 1 : Number(token.text.slice(1));
      if (number < 1 || number > MAX_PARAMETER_NUMBER) {
        throw new HranaError("ARGS_INVALID", `Parameter number ${token.text} is out of range`);
      }
      highestNumber = Math.max(highestNumber, number);
      key = `?${number}`;
      value = args[number - 1];
      if (value === undefined) {
        throw new HranaError("ARGS_INVALID", `Missing positional argument ${number}`);
      }
    } else {
      value = named.resolve(token.text);
    }

    let expression = expressions.get(key);
    if (expression === undefined) {
      params.push(toSqlStorageValue(value));
      expression = parameterExpression(params.length, value);
      expressions.set(key, expression);
    }
    sql += statement.sql.slice(copiedUntil, token.start) + expression;
    copiedUntil = token.start + token.text.length;
  }

  if (args.length > highestNumber) {
    throw new HranaError(
      "ARGS_INVALID",
      `Expected ${highestNumber} positional arguments but received ${args.length}`,
    );
  }
  named.assertAllUsed();
  return { sql: sql + statement.sql.slice(copiedUntil), params };
}
