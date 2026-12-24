import type { SnapshotRingStats } from "@takten/ecs";
import type { App, FrameClock } from "@takten/core";
import { logger } from "@takten/log";
import type { EntityDifference } from "@takten/replay";

import { ByteWriter, type ByteReader } from "./bytes";
import type { Link } from "./link";
import { checkedInteger, Net, readSeats, type NetConfig } from "./plugin";
import {
  inputBudget,
  Message,
  readEntries,
  readTiming,
  writeEntries,
  writeTiming,
  type EntryRules,
} from "./protocol";
import type { InputStream } from "./stream";
import { Timeline } from "./timeline";
import { isCongested, type PeerId, type Transport, type TransportEvent } from "./transport";

export interface SessionOptions {
  readonly transport: Transport;
  /** `platform.clock`. */
  readonly clock: Pick<FrameClock, "now">;
  /**
   * Steps between reading the local player and using it, 0 to 30. More means fewer corrections and slower controls.
   * Default 2 for rollback and 6 for lockstep, where the game stutters if it is shorter than the way to the others.
   */
  readonly inputDelay?: number;
  /**
   * Seconds without a sign of life before a peer is dropped. The host also drops a player for whose input everyone had to
   * wait that long, in one go or little by little: whoever holds the game up less than a third of the time stays.
   * Default 5.
   */
  readonly timeout?: number;
  /** Most new steps per frame, also while catching up. Corrections come on top. Default 8. */
  readonly maxStepsPerFrame?: number;
}

export type SessionEvent =
  /** Host only. `reason` tells why a player left. */
  | { readonly type: "join"; readonly seat: number }
  | { readonly type: "leave"; readonly seat: number; readonly reason: string }
  /** Client only: the host gave this machine control of its seat. */
  | { readonly type: "start"; readonly seat: number }
  /** Client only: the connection is gone, or the host refused it. `reconnect` or `close`. */
  | { readonly type: "lost"; readonly reason: string }
  | { readonly type: "desync"; readonly desync: Desync }
  | { readonly type: "close"; readonly reason: string };

/** This machine computed something else than the host. It then continues from the host's state. */
export interface Desync {
  /** Start of the first compared step whose state differs: the fault is in a step before it. */
  readonly step: number;
  /** The last compared step whose state was equal, -1 if none was. With `checkpointEvery: 1` it is `step - 1`. */
  readonly lastEqualStep: number;
  /**
   * `expected` is the host's. Empty when the difference is in a resource, the RNG or the bookkeeping of entity slots;
   * undefined on the host, and where the host's state for this step did not arrive.
   */
  readonly differences: readonly EntityDifference[] | undefined;
}

export interface SessionStats {
  readonly history: SnapshotRingStats;
  /** Milliseconds to the host and back; on the host, to the slowest client. Undefined until measured. */
  readonly rtt: number | undefined;
  /** Steps that currently rest on guessed input. */
  readonly predicted: number;
  /** Corrections so far, and how many steps they ran again. */
  readonly rollbacks: number;
  readonly resimulated: number;
  /** The seat whose input everyone waits for, if any. */
  readonly waitingFor: number | undefined;
}

export const log = logger("net");
const running = new WeakSet<App>();

/** The part of a session that host and clients share: pacing, local input, and the exchange of input. */
export abstract class Session {
  protected readonly config: NetConfig;
  protected readonly timeline: Timeline;
  protected readonly writer = new ByteWriter();
  protected readonly clock: Pick<FrameClock, "now">;
  protected readonly stepMs: number;
  protected readonly stepsPerSecond: number;
  protected readonly timeout: number;
  protected readonly maxStepsPerFrame: number;
  /** Seconds owed to the next step. */
  protected owed = 0;
  /** The seats whose input the last frame lacked. */
  private missing: readonly number[] = [];
  /** The first step whose input comes from this machine. */
  protected ownFrom = Infinity;
  private delay = 0;
  private readonly localEntry: Uint8Array;
  private readonly listeners = new Set<(event: SessionEvent) => void>();
  private sentAt = -Infinity;
  private ended = false;

  constructor(
    protected readonly app: App,
    options: SessionOptions,
    maxPrediction?: number,
  ) {
    if (running.has(app)) throw new Error("[net] this App already has a session; close it first");
    const config = app.get(Net);
    this.config = config;
    this.clock = options.clock;
    this.stepMs = app.stepDt * 1000;
    this.stepsPerSecond = 1 / app.stepDt;
    this.timeout = options.timeout ?? 5;
    this.maxStepsPerFrame = checkedInteger(
      "maxStepsPerFrame",
      options.maxStepsPerFrame ?? 8,
      1,
      60,
    );
    this.inputDelay = options.inputDelay ?? (config.mode === "lockstep" ? 6 : 2);
    this.localEntry = new Uint8Array(1 + config.input.byteLength);
    this.localEntry[0] = 1;
    this.timeline = new Timeline(app, config, maxPrediction);
  }

  /** Takes over the app only once subclass configuration and initialization have succeeded. */
  protected attach(transport: Transport, receive: (event: TransportEvent) => void): () => void {
    const { app, config } = this;
    const unsubscribe = transport.onEvent(receive);
    try {
      app.setStepper((realSeconds) => this.frame(realSeconds));
    } catch (error) {
      unsubscribe();
      throw error;
    }
    if (config.input.liveHook) app.setStepHookEnabled(config.input.liveHook, false);
    config.seatsAlone = undefined;
    config.finalEvents.begin(() => this.finalStep);
    running.add(app);
    config.activeSessionClose = () => this.close("the game was closed");
    return unsubscribe;
  }

  abstract get seat(): number | undefined;
  abstract get stats(): SessionStats;
  /** What happened in the steps before this one is certain, and the same on all machines. */
  abstract get finalStep(): number;

  /** May change at any time. */
  get inputDelay(): number {
    return this.delay;
  }
  set inputDelay(steps: number) {
    this.delay = checkedInteger("inputDelay", steps, 0, MAX_INPUT_DELAY);
  }

  onEvent(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Leaves the game. The App goes on by itself from the current state, with its own loop and live input. The seats of the
   * others become empty in the next step; that of this machine stays taken if it was.
   */
  close(reason = "left the game"): void {
    if (this.ended) return;
    this.ended = true;
    this.config.activeSessionClose = undefined;
    this.closeTransport(reason);
    running.delete(this.app);
    const { config, app, seat } = this;
    app.setStepper(undefined);
    config.finalEvents.end();
    config.seatsAlone = seat !== undefined && readSeats(app).taken(seat) ? 1 << seat : 0;
    const idle = new Uint8Array(config.input.byteLength);
    for (let i = 0; i < config.seats; i++) config.input.write(app, i, idle);
    if (config.input.liveHook) app.setStepHookEnabled(config.input.liveHook, true);
    this.emit({ type: "close", reason });
  }

  protected abstract closeTransport(reason: string): void;
  /** Timers and everything that is sent on its own schedule. */
  protected abstract update(realSeconds: number): void;
  protected abstract get mayRun(): boolean;
  /** How much time to simulate for a frame. */
  protected abstract pace(realSeconds: number): number;
  /** Makes the input of seats without a player final up to what the next step needs. Only the host decides that. */
  protected abstract fillEmptySeats(): void;
  /** A frame of `realSeconds` lost `seconds` of the game to seats whose input is missing. */
  protected abstract countWaiting(
    seats: readonly number[],
    seconds: number,
    realSeconds: number,
  ): void;
  protected abstract sendInput(): void;

  protected emit(event: SessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  /** Seats that keep the next step from running. */
  private missingSeats(): number[] {
    const { streams, confirmed, canAdvance } = this.timeline;
    if (canAdvance) return [];
    return streams.flatMap((stream, seat) => (stream.end === confirmed ? [seat] : []));
  }

  protected statsWith(rtt: number | undefined): SessionStats {
    const { step, confirmed, rollbacks, resimulated } = this.timeline;
    return {
      rtt,
      history: this.timeline.history,
      predicted: Math.max(0, step - confirmed),
      rollbacks,
      resimulated,
      waitingFor: this.missing[0],
    };
  }

  /** The first step this machine still needs input for. */
  protected get neededFrom(): number {
    return this.timeline.step;
  }

  /** The step for which the local player is due to act. */
  protected get presentStep(): number {
    return this.timeline.step;
  }

  /** Reads the local player for every step that is due, from `ownFrom` on. */
  private sampleLocal(): void {
    const { seat, presentStep } = this;
    if (seat === undefined) return;
    const stream = this.timeline.streams[seat] as InputStream;
    while (stream.end >= this.ownFrom && stream.end <= presentStep + this.delay) {
      this.config.input.sample(this.app, stream.end, this.localEntry.subarray(1));
      stream.push(this.localEntry);
    }
  }

  /** `stepsOf(seat)`: from where to where this machine tells the peer about a seat; undefined for not at all. */
  protected sendInputTo(
    transport: Transport,
    peer: PeerId,
    link: Link,
    stepsOf: (seat: number) => { readonly from: number; readonly end: number } | undefined,
  ): void {
    if (isCongested(transport, peer)) return;
    const { streams } = this.timeline;
    const now = this.clock.now();
    const w = this.writer.reset().u8(Message.input);
    writeTiming(w, link.timing(this.neededFrom, now));
    for (const stream of streams) w.u32(stream.end);
    const parts = streams.flatMap((stream, seat) => {
      const steps = stepsOf(seat);
      if (!steps) return [];
      const from = Math.max(steps.from, link.sendFrom(seat, transport.lossy));
      const end = Math.min(stream.end, steps.end);
      return from < end ? [{ stream, seat, from, end }] : [];
    });
    w.u8(parts.length);
    const sent = parts.map(({ stream, seat, from, end }, i) => {
      const budget = inputBudget(w, parts.length - i);
      return writeEntries(w, seat, stream, from, end, budget);
    });
    const result = transport.send(peer, w.bytes(), false);
    if (result === "closed") transport.disconnect(peer, "input connection closed");
    if (result === "accepted" || result === "queued")
      parts.forEach(({ seat }, i) => {
        link.sent[seat] = sent[i]!;
      });
  }

  /** Reads what `sendInputTo` wrote. Returns the step it tells, unless a newer message came first. */
  protected receiveInput(
    r: ByteReader,
    link: Link,
    rules: Omit<EntryRules, "isValid">,
  ): number | undefined {
    const { streams } = this.timeline;
    const now = this.clock.now();
    const timing = readTiming(r);
    const acks = streams.map(() => r.u32());
    const { input } = this.config;
    const isValid = (block: Uint8Array) => input.isValid?.(block) ?? true;
    const additions = Array.from({ length: r.u8() }, () =>
      readEntries(r, streams, { ...rules, isValid }),
    );
    r.end();
    const isNewest = link.receiveTiming(timing, now);
    streams.forEach((stream, seat) => {
      // More than we have is a lie, and would make us skip input the peer needs.
      link.acknowledge(seat, Math.min(acks[seat] as number, stream.end));
    });
    for (const add of additions) add();
    return isNewest ? timing.step : undefined;
  }

  private frame(realSeconds: number): { steps: number; alpha: number } {
    this.update(realSeconds);
    if (this.ended || !this.mayRun) return { steps: 0, alpha: 0 };
    const { timeline } = this;
    const dt = this.app.stepDt;
    // Before correcting: the last steps of a player who left have to run again without them.
    this.fillEmptySeats();
    timeline.reconcile();

    this.owed += this.pace(realSeconds);
    let steps = 0;
    let missing: number[] = [];
    while (this.owed >= dt && steps < this.maxStepsPerFrame && !this.ended && this.mayRun) {
      this.sampleLocal();
      this.fillEmptySeats();
      // The step before may have removed a player.
      timeline.reconcile();
      missing = this.missingSeats();
      if (missing.length > 0) break;
      timeline.advance();
      this.owed -= dt;
      steps++;
    }
    if (this.ended) return { steps, alpha: this.owed / dt };
    if (!this.mayRun) {
      this.owed = 0;
      this.missing = [];
      this.sendInputIfDue();
      return { steps, alpha: 0 };
    }
    // Time that could not be simulated is gone: everybody waits, or this machine is too slow.
    const lost = Math.max(0, this.owed - dt * 0.999);
    this.owed -= lost;
    this.missing = missing;
    // A pause of this machine does not count against the others.
    const seconds = Math.min(realSeconds, 0.25);
    this.countWaiting(missing, missing.length > 0 ? Math.min(lost, seconds) : 0, seconds);
    this.sendInputIfDue();
    return { steps, alpha: this.owed / dt };
  }

  /** Also while waiting, so that acknowledgements and lost input keep flowing. */
  protected sendInputIfDue(): void {
    const now = this.clock.now();
    if (now - this.sentAt < this.stepMs * 0.9) return;
    this.sentAt = now;
    this.sendInput();
  }
}

export const MAX_INPUT_DELAY = 30;
