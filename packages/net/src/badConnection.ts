import type { FrameClock } from "@takten/core";
import { createRng } from "@takten/math";

import { ArrivalQueue, Lane, PERFECT, type NetworkConditions } from "./conditions";
import type { Transport, TransportEvent } from "./transport";

export interface BadConnectionOptions extends Partial<NetworkConditions> {
  /** `platform.clock`. */
  readonly clock: Pick<FrameClock, "now">;
  readonly seed?: number;
  /**
   * Whether unreliable messages can get lost. Default: as with the transport. Without it, as over a WebSocket, a lost
   * message holds up those behind it.
   */
  readonly lossy?: boolean;
}

export interface BadConnection extends Transport {
  /** May change at any time. */
  conditions: NetworkConditions;
  readonly isCut: boolean;
  /** As if the cable was pulled: nothing gets through in either direction, and nobody is told. */
  cut(): void;
  /** What was held up in the meantime arrives now. Unreliable messages that this machine sent are lost. */
  restore(): void;
}

/**
 * Puts a bad connection in front of any transport, for trying out a game on one computer. The conditions apply to what
 * this end sends, so wrap both ends. Runs in real time; tests use `MemoryNetwork`.
 */
export function badConnection(
  transport: Transport,
  { clock, seed = 1, lossy = transport.lossy, ...conditions }: BadConnectionOptions,
): BadConnection {
  const listeners = new Set<(event: TransportEvent) => void>();
  const lane = new Lane(createRng(seed));
  const queue = new ArrivalQueue<() => void>();
  let isCut = false;
  let heldIn: (() => void)[] = [];
  let heldOut: { readonly bytes: number; readonly deliver: () => void }[] = [];
  let heldBytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = () => {
    clearTimeout(timer);
    if (queue.next === undefined) return;
    // Rounded up: a timer that is a little early would find nothing.
    timer = setTimeout(deliverDue, Math.max(0, Math.ceil(queue.next - clock.now())));
  };
  const deliverDue = () => {
    for (let due = queue.take(clock.now()); due; due = queue.take(clock.now())) due.item();
    schedule();
  };
  const pass = (reliable: boolean, bytes: number, deliver: () => void) => {
    for (const at of lane.arrivals(clock.now(), connection.conditions, reliable, bytes)) {
      queue.add(at, deliver);
    }
    schedule();
  };
  const passInOrder = (deliver: () => void, bytes = 0) => {
    if (isCut) heldOut.push({ bytes, deliver });
    else pass(true, bytes, deliver);
  };

  transport.onEvent((event) => {
    if (!isCut) {
      for (const listener of listeners) listener(event);
      return;
    }
    const copy = event.type === "message" ? { ...event, bytes: event.bytes.slice() } : event;
    heldIn.push(() => {
      for (const listener of listeners) listener(copy);
    });
  });

  const connection: BadConnection = {
    conditions: { ...PERFECT, ...conditions },
    lossy,
    get isCut() {
      return isCut;
    },
    cut() {
      isCut = true;
    },
    restore() {
      isCut = false;
      const [incoming, outgoing] = [heldIn, heldOut];
      [heldIn, heldOut, heldBytes] = [[], [], 0];
      for (const { bytes, deliver } of outgoing) pass(true, bytes, deliver);
      for (const deliver of incoming) deliver();
    },
    send(peer, bytes, reliable) {
      const copy = bytes.slice();
      const deliver = () => transport.send(peer, copy, reliable);
      if (!reliable && lossy) {
        if (!isCut) pass(false, copy.length, deliver);
        return;
      }
      if (isCut) heldBytes += copy.length;
      passInOrder(deliver, copy.length);
    },
    waitingBytes(peer) {
      const sent = transport.waitingBytes(peer);
      return sent === undefined ? undefined : sent + heldBytes;
    },
    disconnect: (peer, reason) => passInOrder(() => transport.disconnect(peer, reason)),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close(reason) {
      // Nothing that is held would ever leave.
      if (isCut) transport.close(reason);
      else passInOrder(() => transport.close(reason));
    },
  };
  return connection;
}
