import { createJsonCodec } from "./json-codec";
import { protobufCodec } from "./protobuf-codec";
import type {
  ClientMessage,
  CursorEntry,
  CursorRequest,
  HranaProtocol,
  PipelineRequest,
  PipelineResponse,
  ServerMessage,
} from "./protocol";

/**
 * Translates between wire formats and protocol structures.
 *
 * All `decode*` methods throw a `PROTOCOL_ERROR` {@link HranaError} for malformed input.
 */
export interface HranaCodec {
  /** `Content-Type` of a pipeline response body. */
  readonly contentType: string;
  /** `Content-Type` of a cursor response body. */
  readonly cursorContentType: string;
  /** Whether infinite numbers can be encoded. */
  readonly supportsInfinity: boolean;

  /**
   * Decodes the body of an HTTP pipeline request.
   *
   * @param body - Complete request body.
   * @returns The request, with a `null` baton if the client opens a new stream.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if it is malformed.
   */
  decodePipelineRequest(body: Uint8Array): PipelineRequest;
  /**
   * Encodes the body of an HTTP pipeline response.
   *
   * @param response - Results in the order of the requests.
   * @returns Text for JSON or bytes for Protobuf.
   */
  encodePipelineResponse(response: PipelineResponse): string | Uint8Array;

  /**
   * Decodes the body of an HTTP cursor request.
   *
   * @param body - Complete request body.
   * @returns The request, with a `null` baton if the client opens a new stream.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if it is malformed.
   */
  decodeCursorRequest(body: Uint8Array): CursorRequest;
  /**
   * Encodes the first item of a cursor response, including its framing.
   *
   * @param baton - Baton for the next request on the stream, or `null` if it is closed.
   * @returns A line of JSON, or a Protobuf message with a length prefix.
   */
  encodeCursorHeader(baton: string | null): Uint8Array;
  /**
   * Encodes a subsequent item of a cursor response, including its framing.
   *
   * @param entry - Entry to encode.
   * @returns A line of JSON, or a Protobuf message with a length prefix.
   */
  encodeCursorEntry(entry: CursorEntry): Uint8Array;

  /**
   * Decodes a WebSocket message from the client.
   *
   * @param data - Text frame for JSON or binary frame for Protobuf. The other kind is rejected.
   * @returns The `hello` message or request.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if it is malformed.
   */
  decodeClientMessage(data: string | ArrayBuffer): ClientMessage;
  /**
   * Encodes a WebSocket message to the client.
   *
   * @param message - Message to encode.
   * @returns Text for JSON or bytes for Protobuf, which determines the kind of frame.
   */
  encodeServerMessage(message: ServerMessage): string | Uint8Array;
}

const CODECS: Readonly<Record<HranaProtocol, HranaCodec>> = {
  hrana2: createJsonCodec(2),
  hrana3: createJsonCodec(3),
  "hrana3-protobuf": protobufCodec,
};

/**
 * Returns the codec of a protocol.
 *
 * @param protocol - Protocol version and encoding.
 * @returns The shared, stateless codec.
 */
export function getCodec(protocol: HranaProtocol): HranaCodec {
  return CODECS[protocol];
}

/**
 * Selects the protocol of a WebSocket connection.
 *
 * @param header - Value of the `Sec-WebSocket-Protocol` request header.
 * @returns The first protocol in the client's order of preference that the server supports, or
 * `null` if there is none.
 */
export function negotiateProtocol(header: string | null): HranaProtocol | null {
  const offered = (header ?? "").split(",").map((name) => name.trim());
  const isSupported = (name: string): name is HranaProtocol => Object.hasOwn(CODECS, name);
  return offered.find(isSupported) ?? null;
}
