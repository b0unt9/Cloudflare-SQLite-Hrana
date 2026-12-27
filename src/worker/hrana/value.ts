/** A SQL value as defined by the Hrana protocol, independent of its wire encoding. */
export type HranaValue =
  | { readonly type: "null" }
  | { readonly type: "integer"; readonly value: bigint }
  | { readonly type: "float"; readonly value: number }
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "blob"; readonly value: Uint8Array };

/** An argument that is bound to a statement parameter by name. */
export interface HranaNamedArg {
  /** Parameter name, with or without its `:`, `@` or `$` prefix. */
  readonly name: string;
  readonly value: HranaValue;
}
