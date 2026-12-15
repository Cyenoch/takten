/**
 * What `relayTransport` and a relay server say to each other, in binary WebSocket messages: one byte that names the
 * frame, the peer as u16, and the rest. A relay only reads these three bytes of what players send each other.
 *
 * A host connects with `?host`, a client with `?join=CODE`.
 */
export const Frame = {
  /** Relay: you are in. The peer is your own id; the rest is the room's code as text. */
  room: 1,
  /** Relay, to the host: a client came. */
  connect: 2,
  /**
   * Text tells the reason. From the relay: this peer is gone. From a host: remove this client, or with peer 0 close the
   * room. From a client: I leave.
   */
  disconnect: 3,
  /** The rest is for, or from, this peer. */
  data: 4,
} as const;

export const FRAME_HEADER_BYTES = 3;
export { ByteReader, ByteWriter, MalformedMessage } from "./bytes";
export { MAX_MESSAGE_BYTES } from "./protocol";
export { HOST, type PeerId } from "./transport";
