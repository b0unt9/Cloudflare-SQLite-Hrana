import type { CursorRegistry } from "../engine/cursor-registry";
import { toErrorInfo } from "../errors";
import type { HranaCodec } from "../hrana/codec";
import type { CursorEntry } from "../hrana/protocol";

/** Size at which a chunk is handed to the network. */
const CHUNK_BYTES = 64 * 1024;

function concat(parts: readonly Uint8Array[], length: number): Uint8Array {
  const chunk = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    chunk.set(part, offset);
    offset += part.byteLength;
  }
  return chunk;
}

/** Settings of {@link createCursorStream}. */
export interface CursorStreamOptions {
  /** Entries of the running batch. */
  readonly entries: Generator<CursorEntry, void>;
  /** Registry that closes the cursor if the client stops reading. */
  readonly cursors: CursorRegistry;
  /** Unique key of the cursor in the registry. */
  readonly key: string;
  /** Encoding of the response. */
  readonly codec: HranaCodec;
  /** Baton to announce in the first item. */
  readonly baton: string;
  /** Called before each piece of work on the database. Throws if the client lost its access. */
  readonly authorize: () => void;
  /** Called after each piece of work on the database. */
  readonly onEvent: () => Promise<void>;
}

/**
 * Creates the body of an HTTP cursor response.
 *
 * The batch only advances as fast as the client reads, so results of any size use little memory. This
 * also means that its steps can run long after the request was authenticated.
 *
 * @param options - Running batch, its registry entry, and the callbacks around each piece of work.
 * @returns A byte stream, which is the only kind of stream that RPC can transfer.
 */
export function createCursorStream(options: CursorStreamOptions): ReadableStream<Uint8Array> {
  const { cursors, key, codec } = options;
  cursors.open(key, options.entries);
  let header: Uint8Array | null = codec.encodeCursorHeader(options.baton);

  return new ReadableStream({
    type: "bytes",
    async pull(controller) {
      const parts: Uint8Array[] = [];
      let length = 0;
      const append = (part: Uint8Array) => {
        parts.push(part);
        length += part.byteLength;
      };
      if (header !== null) append(header);
      header = null;

      let done = false;
      try {
        options.authorize();
        const cursor = cursors.use(key);
        while (!done && length < CHUNK_BYTES) {
          const next = cursor.next();
          if (next.done) done = true;
          else append(codec.encodeCursorEntry(next.value));
        }
      } catch (error) {
        append(codec.encodeCursorEntry({ type: "error", error: toErrorInfo(error) }));
        done = true;
      }
      if (done) cursors.close(key);
      await options.onEvent();

      if (length > 0) controller.enqueue(concat(parts, length));
      if (done) {
        controller.close();
        // A pending read into a buffer of the consumer only settles after this call.
        controller.byobRequest?.respond(0);
      }
    },
    cancel() {
      cursors.close(key);
    },
  });
}
