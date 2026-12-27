import { MalformedMessage, type ByteReader, type ByteWriter } from "./bytes";

/** What one unreliable packet told the peer. */
export interface Told {
  /** Entity and part of it; whatever the caller counts versions for. */
  readonly key: number;
  readonly version: number;
}

interface PartState {
  /** The version the peer has. */
  acked: number;
  sent: number;
  sentAt: number;
  /** The first packet that told about it. Older ones did so before it was forgotten. */
  readonly since: number;
}

const REMEMBERED = 64;

/**
 * Keeps one peer up to date over packets that may get lost: each part of the state has a version, and is sent until a
 * packet with its current version is acknowledged. Old versions are never sent again.
 */
export class Delivery {
  private readonly parts = new Map<number, PartState>();
  private readonly packets = new Map<number, readonly Told[]>();
  private turns = new WeakMap<object, number>();
  private lastTurn = 0;
  private nextPacket = 1;
  /** The newest packet that the peer says arrived. */
  private answered = 0;
  private newest = 0;
  /** Bit `i`: packet `newest - 1 - i` arrived. */
  private before = 0;

  /** Whether to tell the peer now: it lacks this version, and no packet with it can still be on its way. */
  isDue(key: number, version: number, now: number, resendAfter: number): boolean {
    const part = this.parts.get(key);
    if (!part) return true;
    if (part.acked >= version) return false;
    return part.sent < version || now - part.sentAt > resendAfter;
  }

  has(key: number, version: number): boolean {
    return (this.parts.get(key)?.acked ?? -1) >= version;
  }

  /** Whether the peer was ever told about this part. */
  knows(key: number): boolean {
    return this.parts.has(key);
  }

  /** Waiting for a turn gives no delivery credit. An unsent group can disappear before its first entry. */
  turn(group: object): number {
    const turn = this.turns.get(group);
    if (turn !== undefined) return turn;
    this.turns.set(group, this.lastTurn);
    return this.lastTurn;
  }

  /** Preserve the order within each accepted packet, even when the clock has not advanced. */
  served(group: object): void {
    this.turns.set(group, ++this.lastTurn);
  }

  /** The peer is the source of this version. */
  know(key: number, version: number): void {
    this.parts.set(key, { acked: version, sent: version, sentAt: 0, since: this.nextPacket });
  }

  /** As if the peer had never heard of it, also where an answer to an old packet is still on its way. */
  forget(key: number): void {
    this.parts.delete(key);
  }

  /** Whether the peer has not answered the last packet yet. */
  get isUnanswered(): boolean {
    return this.answered < this.nextPacket - 1;
  }

  /** Reserve nothing until the transport accepts a frame. */
  outgoing() {
    if (this.nextPacket > 0xffffffff) throw new RangeError("[net] packet sequence exhausted");
    return { packet: this.nextPacket, newest: this.newest, before: this.before >>> 0 };
  }

  accepted(told: readonly Told[], now: number): void {
    const packet = this.nextPacket++;
    this.packets.set(packet, told);
    this.packets.delete(packet - REMEMBERED);
    for (const { key, version } of told) {
      const { acked = -1, since = packet } = this.parts.get(key) ?? {};
      this.parts.set(key, { acked, sent: version, sentAt: now, since });
    }
  }

  resetParts(): void {
    this.parts.clear();
    this.packets.clear();
    this.turns = new WeakMap();
    this.lastTurn = 0;
  }

  validate({
    packet,
    newest,
    before,
  }: {
    packet: number;
    newest: number;
    before: number;
  }): boolean {
    if (
      !packet ||
      newest >= this.nextPacket ||
      (newest <= 32 && before >= 2 ** Math.max(0, newest - 1))
    )
      throw new MalformedMessage("invalid delivery packet or unsent acknowledgment");
    return packet > this.newest;
  }

  writeHeader(w: ByteWriter): void {
    const { packet, newest, before } = this.outgoing();
    w.u32(packet).u32(newest).u32(before);
  }

  /**
   * `isNewest` is false for a packet that a newer one has overtaken: it is ignored, and so sent again. `hasAnswer`: the
   * peer got a packet it had not got before.
   */
  readHeader(r: ByteReader): { readonly isNewest: boolean; readonly hasAnswer: boolean } {
    const [packet, newest, before] = [r.u32(), r.u32(), r.u32()];
    if (newest >= this.nextPacket) {
      throw new MalformedMessage("it acknowledges a packet that was never sent");
    }
    return this.receive({ packet, newest, before });
  }

  receive({ packet, newest, before }: { packet: number; newest: number; before: number }) {
    const hasAnswer = newest > this.answered;
    if (hasAnswer) this.answered = newest;
    this.acknowledge(newest);
    for (let i = 0; i < 32; i++) if (before & (1 << i)) this.acknowledge(newest - 1 - i);
    if (packet <= this.newest) return { isNewest: false, hasAnswer };
    const skipped = packet - this.newest;
    // The previous newest one becomes bit `skipped - 1`.
    this.before =
      skipped > 32 || this.newest === 0
        ? 0
        : (skipped === 32 ? 0 : this.before << skipped) | (1 << (skipped - 1));
    this.newest = packet;
    return { isNewest: true, hasAnswer };
  }

  private acknowledge(packet: number): void {
    const told = this.packets.get(packet);
    if (!told) return;
    this.packets.delete(packet);
    for (const { key, version } of told) {
      const part = this.parts.get(key);
      if (part && part.since <= packet) part.acked = Math.max(part.acked, version);
    }
  }
}
