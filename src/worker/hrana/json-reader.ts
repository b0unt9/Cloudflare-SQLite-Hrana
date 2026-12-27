import { HranaError } from "../errors";

/** Reads the fields of an untrusted JSON object and reports the path of any invalid one. */
export class JsonReader {
  readonly #fields: Readonly<Record<string, unknown>>;

  /**
   * @param value - Parsed JSON value that should be an object.
   * @param path - Location of the value, for error messages.
   */
  constructor(
    value: unknown,
    private readonly path: string,
  ) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new HranaError("PROTOCOL_ERROR", `Expected ${path} to be an object`);
    }
    this.#fields = value as Record<string, unknown>;
  }

  /**
   * Creates the error for a field that has the wrong type or value.
   *
   * @param name - Name of the field.
   * @param expected - Description of a valid value, such as `a string`.
   * @returns A `PROTOCOL_ERROR` for the caller to throw.
   */
  invalid(name: string, expected: string): HranaError {
    return new HranaError("PROTOCOL_ERROR", `Expected ${this.path}.${name} to be ${expected}`);
  }

  #get(name: string): unknown {
    // Inherited properties such as `constructor` are not part of the message.
    return Object.hasOwn(this.#fields, name) ? this.#fields[name] : undefined;
  }

  /**
   * Reports whether a field is present and not `null`.
   *
   * @param name - Name of the field.
   * @returns `false` if the field is missing or `null`.
   */
  has(name: string): boolean {
    return this.#get(name) !== undefined && this.#get(name) !== null;
  }

  /**
   * Reads a required string.
   *
   * @param name - Name of the field.
   * @returns The string, which may be empty.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if the field is missing or not a string.
   */
  string(name: string): string {
    const value = this.#get(name);
    if (typeof value !== "string") throw this.invalid(name, "a string");
    return value;
  }

  /**
   * Reads an optional string.
   *
   * @param name - Name of the field.
   * @returns The string, or `null` if the field is missing or `null`.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if the field has another type.
   */
  optionalString(name: string): string | null {
    return this.has(name) ? this.string(name) : null;
  }

  /**
   * Reads a required number.
   *
   * @param name - Name of the field.
   * @returns The finite number.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if the field is missing, not a number, or too
   * large.
   */
  number(name: string): number {
    const value = this.#get(name);
    // JSON.parse() turns a number that is too large, such as 1e999, into Infinity.
    if (!Number.isFinite(value)) throw this.invalid(name, "a finite number");
    return value as number;
  }

  /**
   * Reads an optional boolean.
   *
   * @param name - Name of the field.
   * @param fallback - Value to use if the field is missing or `null`.
   * @returns The boolean or the fallback.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if the field has another type.
   */
  boolean(name: string, fallback: boolean): boolean {
    if (!this.has(name)) return fallback;
    const value = this.#get(name);
    if (typeof value !== "boolean") throw this.invalid(name, "a boolean");
    return value;
  }

  /**
   * Reads a required 32-bit signed integer.
   *
   * @param name - Name of the field.
   * @returns The integer.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if the field is missing, has a fraction, or is out
   * of range.
   */
  int32(name: string): number {
    const value = this.number(name);
    if (value !== (value | 0)) throw this.invalid(name, "a 32-bit signed integer");
    return value;
  }

  /**
   * Reads a required 32-bit unsigned integer.
   *
   * @param name - Name of the field.
   * @returns The integer.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if the field is missing, has a fraction, or is out
   * of range.
   */
  uint32(name: string): number {
    const value = this.number(name);
    if (value !== value >>> 0) throw this.invalid(name, "a 32-bit unsigned integer");
    return value;
  }

  /**
   * Reads a required object.
   *
   * @param name - Name of the field.
   * @returns A reader whose errors contain the complete path of a field.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if the field is missing or not an object.
   */
  object(name: string): JsonReader {
    return new JsonReader(this.#get(name), `${this.path}.${name}`);
  }

  /**
   * Reads an object whose fields are checked elsewhere.
   *
   * @param name - Name of the field.
   * @returns The fields without any validation.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if the field is missing or not an object.
   */
  record(name: string): Readonly<Record<string, unknown>> {
    return this.object(name).#fields;
  }

  /**
   * Reads an array of objects. A missing array counts as empty.
   *
   * @param name - Name of the field.
   * @param read - Converts a single item of the array.
   * @returns The converted items in order.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if the field is not an array of objects.
   */
  objects<T>(name: string, read: (item: JsonReader) => T): T[] {
    if (!this.has(name)) return [];
    const value = this.#get(name);
    if (!Array.isArray(value)) throw this.invalid(name, "an array");
    return value.map((item, i) => read(new JsonReader(item, `${this.path}.${name}[${i}]`)));
  }
}
