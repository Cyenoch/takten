import { xxHash32Words } from "@takten/ecs";
import type { App } from "@takten/core";
import { logStepsFrom } from "@takten/log";
import { diffWorlds, type EntityDifference } from "@takten/replay";
import { Effect, type Scope } from "effect";

import { ByteReader, MalformedMessage } from "./bytes";
import { NetSessionError } from "./errors";
import { Link } from "./link";
import {
  maxPackedBytes,
  Message,
  NO_SEAT,
  readState,
  unpackZeros,
  writeHello,
  type StateHeader,
} from "./protocol";
import { log, Session, type SessionOptions, type SessionStats } from "./session";
import { STATE_PARTS_PER_SECOND } from "./stateTransfer";
import { HOST, type Transport, type TransportEvent } from "./transport";
import { copyOfState } from "./worldCopy";

export interface JoinOptions extends SessionOptions {
  /** Only watches, and never runs ahead of what is final. */
  readonly spectator?: boolean;
}

/**
 * `joining`: no state yet, the App stands still. `watching`: it follows the game, as a spectator for good, otherwise
 * until the host gives it control. `lost`: the connection is gone; `reconnect` or `close`.
 */
export type ClientStatus = "joining" | "watching" | "playing" | "lost" | "closed";

interface Divergence {
  readonly step: number;
  readonly lastEqualStep: number;
  readonly bytes: Uint8Array;
}

/** Steps behind the host from which a client runs extra steps instead of a slightly faster clock. */
const CATCH_UP_FROM = 8;
/** So close to the host, a client may ask to play, and a repaired one is back in the present. */
const READY_WITHIN = 4;
const PRESENT_WITHIN = 2;
/** Our input goes at most this many steps ahead of the newest one we know the host to have reached. */
const MAX_LEAD = 120;
const MAX_HASHES = 600;

const randomId = () =>
  Array.from({ length: 4 }, () => Math.floor(Math.random() * 0x100000000).toString(36)).join("-");

class ClientSession extends Session {
  status: ClientStatus = "joining";
  /** Why the connection was lost or the session closed. */
  reason: string | undefined;
  private readonly clientId = randomId();
  private transport: Transport;
  private unsubscribe = () => {};
  private link: Link;
  private ownSeat: number | undefined;
  private welcomed = false;
  private hasState = false;
  private askedToPlay = false;
  private incoming:
    { header: StateHeader; readonly packed: Uint8Array; length: number } | undefined;
  /** The host's step minus our clock in steps: constant while both run at normal speed. */
  private phase: number | undefined;
  private hashes: { readonly step: number; readonly hash: number }[] = [];
  private lastEqualStep = 0;
  private divergence: Divergence | undefined;
  /** From a desync until all steps since have run again on the host's state. */
  private isRepairing = false;
  /** The newest step the host told us it has reached. */
  private toldStep = 0;
  private hasJoinedBefore = false;

  constructor(
    app: App,
    private readonly options: JoinOptions,
  ) {
    super(app, options, options.spectator ? 0 : undefined);
    this.transport = options.transport;
    this.link = this.newLink();
    this.unsubscribe = this.attach(this.transport, (event) => this.receive(event));
  }

  get seat(): number | undefined {
    return this.ownSeat;
  }

  get stats(): SessionStats {
    return this.statsWith(this.link.rtt);
  }

  /**
   * Where this machine computed something else than the host, the host is right, and what it has not got of our input does
   * not count. The same state on both proves everything before it.
   */
  get finalStep(): number {
    return this.lastEqualStep;
  }

  /** Comes back after `lost` over a new transport: to the same seat if it is still free, and the host's current state. */
  reconnect(transport: Transport): void {
    if (this.status !== "lost") {
      throw new NetSessionError({
        operation: "reconnect",
        detail: `reconnect needs a lost connection, but the session is ${this.status}`,
      });
    }
    this.transport = transport;
    this.link = this.newLink();
    this.status = "joining";
    this.reason = undefined;
    this.ownSeat = undefined;
    this.ownFrom = Infinity;
    this.welcomed = false;
    this.hasState = false;
    this.askedToPlay = false;
    this.incoming = undefined;
    this.phase = undefined;
    this.hashes = [];
    this.divergence = undefined;
    this.isRepairing = false;
    this.connect();
  }

  override close(reason?: string): void {
    this.status = "closed";
    super.close(reason);
  }

  protected closeTransport(reason: string): void {
    this.unsubscribe();
    this.transport.close(reason);
  }

  protected get mayRun(): boolean {
    return this.hasState && this.status !== "lost";
  }

  protected override get neededFrom(): number {
    const { timeline, incoming, divergence } = this;
    if (!this.hasState && incoming) return incoming.header.step;
    // A state that is on its way or will be starts there.
    return Math.min(timeline.step, divergence?.step ?? Infinity);
  }

  /** A repair holds up this machine. The others must not wait for its input, so that follows the host's clock meanwhile. */
  protected override get presentStep(): number {
    const { step } = this.timeline;
    const { hostStep } = this;
    if (!this.isRepairing || hostStep === undefined) return step;
    const limit = Math.min(this.toldStep + MAX_LEAD, this.inputLimit - 1 - this.inputDelay);
    return Math.max(step, Math.min(Math.floor(hostStep), limit));
  }

  protected pace(realSeconds: number): number {
    const behind = this.stepsBehind();
    if (behind === undefined) return realSeconds;
    if (behind > CATCH_UP_FROM) return this.maxStepsPerFrame * this.app.stepDt;
    return realSeconds * (1 + Math.max(-0.25, Math.min(0.25, behind * 0.05)));
  }

  protected fillEmptySeats(): void {
    // The host tells who is there.
  }

  protected countWaiting(): void {
    // Only the host can decide to go on without someone. If it is gone too, the connection times out.
  }

  protected update(realSeconds: number): void {
    if (this.status === "lost") return;
    this.link.silentFor += Math.min(realSeconds, 0.25);
    if (this.link.silentFor > this.timeout) {
      this.lose("the host does not answer");
      return;
    }
    if (!this.hasState) {
      if (this.welcomed) this.sendInputIfDue();
      return;
    }
    this.compareHashes();
    if (!this.divergence && this.isPresent(PRESENT_WITHIN)) this.isRepairing = false;
    if (this.askedToPlay || this.ownSeat === undefined) return;
    if (this.isPresent(READY_WITHIN)) {
      this.askedToPlay = true;
      this.sendSignal(Message.ready);
    }
  }

  protected sendInput(): void {
    // Before that, we know no step that could be acknowledged.
    if (!this.hasState && !this.incoming) return;
    this.sendInputTo(this.transport, HOST, this.link, (seat) =>
      seat === this.ownSeat ? { from: this.ownFrom, end: Infinity } : undefined,
    );
  }

  private newLink(): Link {
    const messagesPerSecond = (10 * 1000) / this.stepMs + STATE_PARTS_PER_SECOND;
    return new Link(this.config.seats, messagesPerSecond, this.clock.now());
  }

  private connect(): void {
    this.unsubscribe();
    this.unsubscribe = this.transport.onEvent((event) => this.receive(event));
  }

  private lose(reason: string): void {
    this.closeTransport(reason);
    this.status = "lost";
    this.reason = reason;
    log.info("Lost the host: {reason}", { reason });
    this.emit({ type: "lost", reason });
  }

  private get hostStep(): number | undefined {
    return this.phase === undefined ? undefined : this.phase + this.clock.now() / this.stepMs;
  }

  private stepsBehind(): number | undefined {
    const { hostStep } = this;
    if (hostStep === undefined) return undefined;
    return hostStep - (this.timeline.step + this.owed / this.app.stepDt);
  }

  /** Within so many steps of the host, or as close as the input of distant players lets us get. */
  private isPresent(steps: number): boolean {
    const behind = this.stepsBehind();
    if (behind === undefined) return false;
    const isHeldBack = this.timeline.stepsLeft < READY_WITHIN;
    return behind < (isHeldBack ? this.stepsPerSecond : steps);
  }

  private get inputLimit(): number {
    return this.timeline.inputLimit(this.neededFrom);
  }

  private sendReliable(bytes: Uint8Array) {
    const result = this.transport.send(HOST, bytes, true);
    if (result === "dropped" || result === "closed") {
      this.lose("reliable send declined");
      return false;
    }
    return true;
  }

  private sendSignal(type: number): void {
    this.sendReliable(this.writer.reset().u8(type).bytes());
  }

  private receive(event: TransportEvent): void {
    if (event.type === "connect") {
      const { fingerprint } = this.config;
      const spectator = this.options.spectator ?? false;
      writeHello(this.writer.reset(), { fingerprint, client: this.clientId, spectator });
      this.sendReliable(this.writer.bytes());
    } else if (event.type === "message") {
      try {
        this.link.accept(event.bytes, this.clock.now());
        this.read(new ByteReader(event.bytes));
      } catch (error) {
        if (!(error instanceof MalformedMessage)) throw error;
        this.lose(`the host broke the protocol: ${error.message}`);
      }
    } else {
      this.lose(event.reason);
    }
  }

  private read(r: ByteReader): void {
    const type = r.u8();
    switch (type) {
      case Message.welcome: {
        const seat = r.u8();
        r.end();
        if (seat !== NO_SEAT && seat >= this.config.seats) {
          throw new MalformedMessage(`seat ${seat} does not exist`);
        }
        this.ownSeat = seat === NO_SEAT ? undefined : seat;
        this.welcomed = true;
        if (this.ownSeat !== undefined) this.transport.onClientPhase?.("loading", this.ownSeat);
        return;
      }
      case Message.state: {
        const isExpected = this.hasState ? this.divergence !== undefined : this.welcomed;
        if (!isExpected || this.incoming) throw new MalformedMessage("a state nobody asked for");
        const header = readState(r, this.timeline.streams);
        const { packedBytes, stateBytes } = header;
        if (
          stateBytes % 4 !== 0 ||
          stateBytes > this.app.world.arenaByteLength ||
          packedBytes > maxPackedBytes(stateBytes)
        ) {
          throw new MalformedMessage("the announced state has an impossible length");
        }
        this.incoming = { header, packed: new Uint8Array(packedBytes), length: 0 };
        if (!this.hasState) {
          const { step, previous } = header;
          this.timeline.streams.forEach((stream, seat) => stream.reset(step, previous[seat]));
          this.link.resetStreams(step);
        }
        return;
      }
      case Message.stateChunk:
        this.receiveChunk(r);
        return;
      case Message.start: {
        const from = r.u32();
        r.end();
        const stream = this.timeline.streams[this.ownSeat ?? -1];
        if (!stream || !this.askedToPlay || this.ownFrom !== Infinity || from < stream.end) {
          throw new MalformedMessage("an unexpected start");
        }
        this.ownFrom = from;
        this.status = "playing";
        this.transport.onClientPhase?.("playing", this.ownSeat as number);
        this.emit({ type: "start", seat: this.ownSeat as number });
        return;
      }
      case Message.hashes:
        for (let count = r.u8(); count > 0; count--) {
          this.hashes.push({ step: r.u32(), hash: r.u32() });
        }
        r.end();
        if (this.hashes.length > MAX_HASHES) this.hashes.splice(0, this.hashes.length - MAX_HASHES);
        return;
      case Message.input:
        if (this.hasState || this.incoming) this.receiveHostInput(r);
        return;
      default:
        throw new MalformedMessage(`unknown message ${type}`);
    }
  }

  private receiveHostInput(r: ByteReader): void {
    const { inputLimit } = this;
    const hostStep = this.receiveInput(r, this.link, {
      mayWrite: () => true,
      allowEmpty: true,
      limit: (seat) => (seat === this.ownSeat ? Math.min(inputLimit, this.ownFrom) : inputLimit),
    });
    const { rtt } = this.link;
    if (hostStep === undefined) return;
    this.toldStep = hostStep;
    // Behind parts of a state the messages come late, which looks like a host that has become slower.
    if (rtt === undefined || (this.divergence && this.phase !== undefined)) return;
    const sample = hostStep + (rtt / 2 - this.clock.now()) / this.stepMs;
    const jumped = this.phase === undefined || Math.abs(sample - this.phase) > CATCH_UP_FROM;
    this.phase = jumped ? sample : (this.phase as number) + (sample - (this.phase as number)) * 0.1;
  }

  private receiveChunk(r: ByteReader): void {
    const { incoming } = this;
    const part = r.raw(r.remaining);
    if (!incoming || incoming.length + part.length > incoming.packed.length) {
      throw new MalformedMessage("an unexpected part of a state");
    }
    incoming.packed.set(part, incoming.length);
    incoming.length += part.length;
    const w = this.writer.reset().u8(Message.arrived).u32(incoming.length);
    if (!this.sendReliable(w.bytes())) return;
    if (incoming.length < incoming.packed.length) return;
    this.incoming = undefined;
    this.loadState(incoming.header, incoming.packed);
  }

  private loadState(header: StateHeader, packed: Uint8Array): void {
    const { step, hash, previous, stateBytes } = header;
    const { streams } = this.timeline;
    const bytes = unpackZeros(new ByteReader(packed), stateBytes);
    if (xxHash32Words(new Uint32Array(bytes.buffer)) !== hash) {
      throw new MalformedMessage("the state is damaged");
    }
    const first = !this.hasState;
    const { world } = this.app;
    const current = world.snapshot();
    const generation = world.restoreCount;
    const before = this.divergence && copyOfState(world, this.divergence.bytes);
    try {
      this.timeline.load(step, bytes);
    } catch (error) {
      if (world.restoreCount !== generation) {
        try {
          world.restore(current);
        } catch (recovery) {
          this.reason = `state load failed: ${String(error)}. Checkpoint recovery failed: ${String(recovery)}`;
          this.close(this.reason);
          return;
        }
      }
      throw new MalformedMessage(`the state does not load: ${String(error)}`, { cause: error });
    }
    streams.forEach((stream, seat) => {
      // Otherwise the input since then is here already.
      if (!stream.has(step - 1)) stream.reset(step, previous[seat]);
    });
    this.hashes = this.hashes.filter((h) => h.step > step);
    if (first) {
      this.hasState = true;
      this.status = "watching";
      if (this.ownSeat !== undefined) this.transport.onClientPhase?.("ready", this.ownSeat);
      if (!this.hasJoinedBefore) logStepsFrom(this.app, step);
      this.hasJoinedBefore = true;
    } else if (this.divergence) {
      const { divergence } = this;
      this.divergence = undefined;
      const comparable = before !== undefined && divergence.step === step;
      this.reportDesync(divergence, comparable ? diffWorlds(this.app.world, before) : undefined);
    }
    this.lastEqualStep = step;
  }

  private compareHashes(): void {
    if (this.divergence) return;
    while (this.hashes.length > 0) {
      const { step, hash } = this.hashes[0] as { step: number; hash: number };
      if (step > this.timeline.settled) return;
      const own = this.timeline.finalCheckpoint(step);
      this.hashes.shift();
      if (!own) continue;
      if (own.hash === hash) {
        this.lastEqualStep = step;
        continue;
      }
      this.divergence = { step, lastEqualStep: this.lastEqualStep, bytes: own.bytes.slice() };
      this.hashes = [];
      if (!this.app.options.rollback) {
        this.reportDesync(this.divergence, undefined);
        this.lose(`the game differs from the host's at step ${step}`);
        return;
      }
      this.isRepairing = true;
      this.sendReliable(this.writer.reset().u8(Message.diverged).u32(step).bytes());
      return;
    }
  }

  private reportDesync(
    { step, lastEqualStep }: Divergence,
    differences: readonly EntityDifference[] | undefined,
  ): void {
    log.error("The game differs from the host's at step {at}, last equal at step {lastEqualStep}", {
      at: step,
      lastEqualStep,
      components: [...new Set(differences?.flatMap((d) => d.fields.map((f) => f.component)))],
    });
    this.emit({ type: "desync", desync: { step, lastEqualStep, differences } });
  }
}

export type { ClientSession };

/**
 * Joins the game of the host at the other end of the transport, tied to the caller's `Scope`.
 * The App is built like the host's, with the same seed; its state is replaced by the host's.
 * Closing the `Scope` closes the session and transport cleanly.
 */
export const joinGame = Effect.fn("Net.joinGame")(function* (
  app: App,
  options: JoinOptions,
): Effect.fn.Return<ClientSession, NetSessionError, Scope.Scope> {
  return yield* Effect.acquireRelease(
    Effect.try({
      try: () => new ClientSession(app, options),
      catch: (cause) =>
        new NetSessionError({
          operation: "join",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    }),
    (session) => Effect.sync(() => session.close("the session scope closed")),
  );
});
