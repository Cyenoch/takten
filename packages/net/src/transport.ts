/** Names a connection within one transport. It comes from the transport, never from a message. */
export type PeerId = number;

/** The host, as its clients see it. */
export const HOST: PeerId = 0;

export type TransportEvent =
  | { readonly type: "connect"; readonly peer: PeerId }
  /** `bytes` is only valid during the call; copy what you keep. */
  | { readonly type: "message"; readonly peer: PeerId; readonly bytes: Uint8Array }
  /** Host only: nothing comes from this client any more. */
  | { readonly type: "disconnect"; readonly peer: PeerId; readonly reason: string }
  /** The whole transport ended or never connected; for a client also when the host is gone. Always the last event. */
  | { readonly type: "close"; readonly reason: string };

export type SendResult = "accepted" | "queued" | "dropped" | "closed";

/**
 * Carries bytes between one host and its clients. A client has a single peer, `HOST`; it starts by connecting to it.
 * No event fires while the transport is being created, so a listener added right away misses nothing.
 */
export interface Transport {
  /** Optional local observer of successful client-side installation and control handoff. */
  readonly onClientPhase?: (phase: "loading" | "ready" | "playing", seat: number) => void;
  /** Whether unreliable messages can be lost or overtake each other. Reliable ones never are. */
  readonly lossy: boolean;
  /**
   * Done with `bytes` when it returns. Accepted and queued writes transfer ownership exactly once. Report dropped or closed when a write is declined.
   */
  send(peer: PeerId, bytes: Uint8Array, reliable: boolean): SendResult;
  /**
   * Bytes for this peer that have not left this machine yet, undefined if unknown. Sessions skip unreliable messages and hold
   * back large states while it is high.
   */
  waitingBytes(peer: PeerId): number | undefined;
  /** A queued write owns its bytes until the socket signals drain. */
  isBackpressured?(peer: PeerId): boolean;
  /** The peer is told the reason. The disconnect event follows, unless the peer was gone already. */
  disconnect(peer: PeerId, reason: string): void;
  onEvent(listener: (event: TransportEvent) => void): () => void;
  close(reason?: string): void;
}

/** The reason when someone is removed whose connection cannot carry the game. Trying again leads to the same. */
export const CONNECTION_TOO_SLOW = "the connection is too slow";

/** More than this takes a moment to leave, and whatever comes after it arrives late. */
const CONGESTED_BYTES = 64 * 1024;

/** Whether to skip a message that the next one replaces anyway. */
export function isCongested(transport: Transport, peer: PeerId): boolean {
  const bytes = transport.waitingBytes(peer);
  return !!transport.isBackpressured?.(peer) || (bytes !== undefined && bytes > CONGESTED_BYTES);
}
