/** Lexical category of a {@link Token}. */
export type TokenKind =
  | "space"
  | "comment"
  /** Unquoted identifier or keyword. */
  | "word"
  /** Identifier in double quotes, backticks or square brackets. */
  | "quoted"
  /** Single-quoted string literal. */
  | "string"
  | "blob"
  | "number"
  /** Bound parameter such as `?`, `?1`, `:name`, `@name` or `$name`. */
  | "variable"
  | "punct"
  /** Text that SQLite's tokenizer rejects. */
  | "illegal";

/** A lexical token. Consecutive tokens cover the input without gaps. */
export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  /** Offset of the first UTF-16 code unit. */
  readonly start: number;
  /**
   * Upper-cased text of a `word`, and an empty string for every other kind.
   *
   * Only ASCII letters are folded, as in SQLite. `String.prototype.toUpperCase()` would also map
   * characters such as U+017F (long s) to `S` and so mistake an identifier for a keyword.
   */
  readonly keyword: string;
}

const TAB = 0x09;
const VT = 0x0b;
const CR = 0x0d;
const BOM = 0xfeff;

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function isHexDigit(c: number): boolean {
  return isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

function isLetter(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

/** Mirrors SQLite's `IdChar`: ASCII alphanumerics, `_`, `$`, and every non-ASCII character. */
function isIdChar(c: number): boolean {
  return isLetter(c) || isDigit(c) || c === 0x5f || c === 0x24 || c >= 0x80;
}

/** Mirrors `sqlite3Isspace`, which, unlike the start of a whitespace token, includes `\v`. */
function isSpace(c: number): boolean {
  return c === 0x20 || (c >= TAB && c <= CR);
}

/**
 * Upper-cases ASCII letters only.
 *
 * @param text - Text to fold.
 * @returns The folded text, in which non-ASCII characters are unchanged.
 */
export function asciiUpperCase(text: string): string {
  return text.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
}

/** Two- and three-character operators, longest first. */
const OPERATORS = ["->>", "->", "||", "==", "<=", "<>", "<<", ">=", ">>", "!="];
const SINGLE_PUNCTUATION = new Set("();,.+-*/%=<>|&~");

/** Scans one token at a time, following `sqlite3GetToken` in SQLite's `tokenize.c`. */
class Scanner {
  #pos = 0;

  constructor(private readonly sql: string) {}

  /** Returns a code unit, or -1 past the end of the input. */
  #at(index: number): number {
    return index < this.sql.length ? this.sql.charCodeAt(index) : -1;
  }

  next(): Token | null {
    const start = this.#pos;
    if (start >= this.sql.length) return null;
    const kind = this.#scan();
    const text = this.sql.slice(start, this.#pos);
    return { kind, text, start, keyword: kind === "word" ? asciiUpperCase(text) : "" };
  }

  #scan(): TokenKind {
    const start = this.#pos;
    const c = this.#at(start);
    const next = this.#at(start + 1);

    // SQLite rejects `\v` at the start of a token but accepts it inside a run of whitespace.
    if (isSpace(c) && c !== VT) {
      this.#skipWhile(start + 1, isSpace);
      return "space";
    }
    // SQLite treats a byte order mark as whitespace, but only at the start of a token. Elsewhere it
    // is an ordinary identifier character.
    if (c === BOM) {
      this.#pos = start + 1;
      return "space";
    }

    const char = this.sql.charAt(start);
    if (char === "-" && next === 0x2d) {
      const end = this.sql.indexOf("\n", start + 2);
      this.#pos = end === -1 ? this.sql.length : end;
      return "comment";
    }
    // `/*` at the very end of the input is two operators. Any other unterminated comment is valid.
    if (char === "/" && next === 0x2a && start + 2 < this.sql.length) {
      const end = this.sql.indexOf("*/", start + 2);
      this.#pos = end === -1 ? this.sql.length : end + 2;
      return "comment";
    }
    if (char === "'" || char === '"' || char === "`") return this.#scanQuoted(char);
    if (char === "[") {
      const end = this.sql.indexOf("]", start + 1);
      this.#pos = end === -1 ? this.sql.length : end + 1;
      return end === -1 ? "illegal" : "quoted";
    }
    if ((char === "x" || char === "X") && next === 0x27) return this.#scanBlob();
    if (isDigit(c) || (char === "." && isDigit(next))) return this.#scanNumber();
    if (char === "?") {
      this.#skipWhile(start + 1, isDigit);
      return "variable";
    }
    if (char === ":" || char === "@" || char === "$" || char === "#") {
      return this.#scanNamedVariable();
    }
    if (isIdChar(c)) {
      this.#skipWhile(start + 1, isIdChar);
      return "word";
    }

    const operator = OPERATORS.find((candidate) => this.sql.startsWith(candidate, start));
    this.#pos = start + (operator?.length ?? 1);
    return operator !== undefined || SINGLE_PUNCTUATION.has(char) ? "punct" : "illegal";
  }

  #skipWhile(from: number, predicate: (c: number) => boolean): void {
    let i = from;
    while (i < this.sql.length && predicate(this.sql.charCodeAt(i))) i++;
    this.#pos = i;
  }

  #scanQuoted(delimiter: string): TokenKind {
    let i = this.#pos + 1;
    for (;;) {
      const end = this.sql.indexOf(delimiter, i);
      if (end === -1) {
        this.#pos = this.sql.length;
        return "illegal";
      }
      if (this.sql.charAt(end + 1) !== delimiter) {
        this.#pos = end + 1;
        return delimiter === "'" ? "string" : "quoted";
      }
      i = end + 2;
    }
  }

  #scanBlob(): TokenKind {
    const digitsStart = this.#pos + 2;
    this.#skipWhile(digitsStart, isHexDigit);
    const digits = this.#pos - digitsStart;
    if (this.sql.charAt(this.#pos) === "'" && digits % 2 === 0) {
      this.#pos++;
      return "blob";
    }
    const end = this.sql.indexOf("'", this.#pos);
    this.#pos = end === -1 ? this.sql.length : end + 1;
    return "illegal";
  }

  #scanNumber(): TokenKind {
    // Underscores are accepted as digit separators since SQLite 3.46.
    const isDigitOrSeparator = (c: number) => isDigit(c) || c === 0x5f;
    const start = this.#pos;
    const isHex = /^0[xX][0-9a-fA-F]/.test(this.sql.slice(start, start + 3));
    if (isHex) {
      this.#skipWhile(start + 3, (c) => isHexDigit(c) || c === 0x5f);
    } else {
      this.#skipWhile(start, isDigitOrSeparator);
      if (this.sql.charAt(this.#pos) === ".") this.#skipWhile(this.#pos + 1, isDigitOrSeparator);
      const exponent = /^[eE][+-]?[0-9]/.exec(this.sql.slice(this.#pos, this.#pos + 3));
      if (exponent !== null) {
        this.#skipWhile(this.#pos + exponent[0].length, isDigitOrSeparator);
      }
    }
    if (!isIdChar(this.#at(this.#pos))) return "number";
    this.#skipWhile(this.#pos, isIdChar);
    return "illegal";
  }

  /** Scans `:name`, `@name` or `$name`, including Tcl forms such as `$ns::name(index)`. */
  #scanNamedVariable(): TokenKind {
    let i = this.#pos + 1;
    let nameLength = 0;
    let kind: TokenKind = "variable";
    for (; i < this.sql.length; i++) {
      const c = this.#at(i);
      if (isIdChar(c)) {
        nameLength++;
      } else if (c === 0x28 && nameLength > 0) {
        do i++;
        while (i < this.sql.length && !isSpace(this.#at(i)) && this.#at(i) !== 0x29);
        if (this.#at(i) === 0x29) i++;
        else kind = "illegal";
        break;
      } else if (c === 0x3a && this.#at(i + 1) === 0x3a) {
        i++;
      } else {
        break;
      }
    }
    this.#pos = i;
    return nameLength === 0 ? "illegal" : kind;
  }
}

/**
 * Splits SQL text into tokens with the same boundaries as SQLite's own tokenizer.
 *
 * Any disagreement with SQLite could hide a write from the read-only guard, so this follows the C
 * source rather than the documentation. The input must not contain NUL characters, at which SQLite
 * stops reading.
 *
 * Tokens are created on demand, because together they take up much more memory than the text.
 *
 * @param sql - SQL text.
 * @returns A generator of every token, including whitespace, comments and illegal text.
 */
export function* tokenize(sql: string): Generator<Token, void> {
  const scanner = new Scanner(sql);
  for (let token = scanner.next(); token !== null; token = scanner.next()) yield token;
}

/**
 * Returns the name that an identifier or string token denotes, without its quotes.
 *
 * @param token - A `word`, `quoted` or `string` token.
 * @returns The unquoted name in its original letter case.
 */
export function unquote(token: Token): string {
  if (token.kind !== "quoted" && token.kind !== "string") return token.text;
  const body = token.text.slice(1, -1);
  const quote = token.text.charAt(0);
  return quote === "[" ? body : body.replaceAll(quote + quote, () => quote);
}
