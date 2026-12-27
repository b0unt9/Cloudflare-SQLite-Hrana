/**
 * The part of `node:buffer` that the Worker uses, provided at runtime by `nodejs_compat`.
 *
 * Declaring it here avoids `@types/node`, whose global types conflict with those of Workers.
 */
declare module "node:buffer" {
  export class Buffer extends Uint8Array<ArrayBuffer> {
    static from(data: string, encoding: "base64"): Buffer;
    static from(data: ArrayBuffer): Buffer;
    static byteLength(data: string): number;
    toString(encoding: "base64"): string;
  }
}
