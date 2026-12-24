import { createRng } from "@takten/math";

import { ArrivalQueue, Lane, PERFECT, type NetworkConditions } from "./conditions";
import { HOST, type PeerId, type Transport, type TransportEvent } from "./transport";

export interface MemoryNetworkOptions extends Partial<NetworkConditions> {
  readonly seed?: number;
  /** False makes every message reliable and ordered, like a WebSocket: a lost one holds up those behind it. */
  readonly lossy?: boolean;
}

interface Delivery {
  readonly to: InMemoryTransport;
  readonly event: TransportEvent;
}

/**
 * One host and its clients inside this process, on a network as bad as you like. The same seed gives the same network.
 * Time only moves in `advance`.
 */
export class MemoryNetwork {
  /** Milliseconds. */
  now = 0;
  conditions: NetworkConditions;
  private readonly random: () => number;
  private readonly queue = new ArrivalQueue<Delivery>();
  private hostEnd: InMemoryTransport | undefined;
  private nextPeer = HOST + 1;

  readonly lossy: boolean;

  constructor({ seed = 1, lossy = true, ...conditions }: MemoryNetworkOptions = {}) {
    this.lossy = lossy;
    this.random = createRng(seed);
    this.conditions = { ...PERFECT, ...conditions };
  }

  /** The host's end. Call it once, before `join`. */
  host(): InMemoryTransport {
    if (this.hostEnd) throw new Error("[net] this MemoryNetwork already has a host");
    this.hostEnd = new InMemoryTransport(this, HOST);
    return this.hostEnd;
  }

  /** The end of a new client. */
  join(): InMemoryTransport {
    if (!this.hostEnd) throw new Error("[net] call host() before join()");
    const client = new InMemoryTransport(this, this.nextPeer++);
    client.link(HOST, this.hostEnd);
    this.hostEnd.link(client.id, client);
    this.post(client, this.hostEnd, { type: "connect", peer: client.id }, true);
    this.post(this.hostEnd, client, { type: "connect", peer: HOST }, true);
    return client;
  }

  /** Moves time forward and delivers everything that is due, in order. */
  advance(ms: number): void {
    const until = this.now + ms;
    for (let due = this.queue.take(until); due; due = this.queue.take(until)) {
      this.now = Math.max(this.now, due.at);
      due.item.to.deliver(due.item.event);
    }
    this.now = until;
  }

  /** @internal */
  post(
    from: InMemoryTransport,
    to: InMemoryTransport,
    event: TransportEvent,
    reliable: boolean,
  ): void {
    const bytes = event.type === "message" ? event.bytes.length : 0;
    for (const at of from.laneTo(to.id).arrivals(this.now, this.conditions, reliable, bytes)) {
      this.queue.add(at, { to, event });
    }
  }

  /** @internal */
  newLane(): Lane {
    return new Lane(this.random);
  }
}

/** An in-process `Transport` endpoint created by `MemoryNetwork`, exposing its assigned `PeerId`. */
export class InMemoryTransport implements Transport {
  readonly lossy: boolean;
  private readonly lanes = new Map<PeerId, Lane>();
  private readonly listeners = new Set<(event: TransportEvent) => void>();
  private readonly peers = new Map<PeerId, InMemoryTransport>();
  private closed = false;

  constructor(
    private readonly network: MemoryNetwork,
    readonly id: PeerId,
  ) {
    this.lossy = network.lossy;
  }

  laneTo(peer: PeerId): Lane {
    const lane = this.lanes.get(peer) ?? this.network.newLane();
    this.lanes.set(peer, lane);
    return lane;
  }

  link(peer: PeerId, end: InMemoryTransport): void {
    this.peers.set(peer, end);
  }

  send(peer: PeerId, bytes: Uint8Array, reliable: boolean): "accepted" | "closed" {
    const to = this.peers.get(peer);
    if (!to || this.closed || to.closed) return "closed";
    const message: TransportEvent = { type: "message", peer: this.id, bytes: bytes.slice() };
    this.network.post(this, to, message, reliable || !this.lossy);
    return "accepted";
  }

  waitingBytes(_peer: PeerId): number {
    return 0;
  }

  disconnect(peer: PeerId, reason: string): void {
    const to = this.peers.get(peer);
    if (!to) return;
    this.network.post(this, to, { type: "disconnect", peer: this.id, reason }, true);
    this.network.post(to, this, { type: "disconnect", peer, reason }, true);
    this.peers.delete(peer);
  }

  onEvent(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(reason = "closed"): void {
    if (this.closed) return;
    for (const peer of this.peers.keys()) this.disconnect(peer, reason);
    this.network.post(this, this, { type: "close", reason }, true);
  }

  deliver(event: TransportEvent): void {
    if (this.closed) return;
    if (event.type === "connect" && !this.peers.has(event.peer)) return;
    if (event.type === "disconnect") {
      this.peers.delete(event.peer);
      // A client without its host has nobody left to talk to.
      if (this.id !== HOST) return this.deliver({ type: "close", reason: event.reason });
    } else if (event.type === "message" && !this.peers.has(event.peer)) {
      return;
    }
    if (event.type === "close") this.closed = true;
    for (const listener of this.listeners) listener(event);
  }
}
