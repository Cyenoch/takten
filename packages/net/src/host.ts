import type { App } from "@takten/core";
import { Effect, type Scope } from "effect";

import { ByteReader, ByteWriter, MalformedMessage } from "./bytes";
import { NetSessionError } from "./errors";
import { Link } from "./link";
import { checkedInteger } from "./plugin";
import { Message, NO_SEAT, packZeros, readHello, writeState, type Hello } from "./protocol";
import { log, MAX_INPUT_DELAY, Session, type SessionOptions, type SessionStats } from "./session";
import {
  STATE_BYTES_PER_SECOND,
  STATE_PARTS_PER_SECOND,
  StatePause,
  StateTransfer,
} from "./stateTransfer";
import { MAX_AHEAD, type InputStream } from "./stream";
import type { Checkpoint } from "./timeline";
import { CONNECTION_TOO_SLOW, type PeerId, type TransportEvent } from "./transport";

/** Authoritative peer identity provided by a server after ticket verification. */
export interface PeerAuth {
  /** Verified player identifier, replacing untrusted `Hello.client`. */
  readonly playerId: string;
  /** Verified role, replacing untrusted `Hello.spectator`. */
  readonly role: "player" | "spectator";
  /** Optional fixed seat assigned by the server. */
  readonly seat?: number;
  /** Monotonically increasing connection generation for this `playerId`, used to ignore stale late disconnects. */
  readonly connectionGen: number;
}

/** The room commits a connection before the host retires its predecessor. */
export interface PeerAdmission {
  bindHost(operations: {
    disconnect(peer: PeerId, reason: string, claim?: PeerAuth): void;
    releasePlayer?(seat: number, reason: string): void;
    setSeatLife?(seat: number, life: "active" | "observing" | "retired"): boolean;
  }): void;
  attach(auth: PeerAuth, peer: PeerId): boolean;
  promotePending(
    auth: PeerAuth,
    peer: PeerId,
  ):
    | {
        readonly seat: number | undefined;
        readonly previousPeer: PeerId | undefined;
        readonly previousSeat: number | undefined;
        publish(): void;
      }
    | undefined;
  disconnected(auth: PeerAuth, peer: PeerId): void;
  releaseSeat(seat: number, reason: string): boolean;
}

export interface HostOptions extends SessionOptions {
  /** @internal Managed rollback commits at connect. Replication waits for Hello. */
  readonly admission?: PeerAdmission;
  /** Whether this machine has a player of its own, in seat 0. False for a dedicated host. Default true. */
  readonly plays?: boolean;
  /** The game waits at its current step until this many players are ready, the host included. Default 1. */
  readonly minPlayers?: number;
  /** Clients that only watch. Default 4. */
  readonly maxSpectators?: number;
  /**
   * Authoritative server identity resolver. When provided:
   * - Connections returning `null` (or `undefined`) are immediately rejected without falling back to `Hello`.
   * - Client-reported `Hello.client` and `Hello.spectator` are ignored.
   * - Reserved seats belong to their `playerId` until `releaseSeat(seat)` is called; full rooms reject new players
   *   while allowing the original `playerId` with a higher `connectionGen` to reclaim their seat.
   */
  readonly resolvePeerAuth?: (peer: PeerId) => PeerAuth | null | undefined;
  /**
   * Optional unified start/run predicate (e.g. `() => state.phase === "running" || state.phase === "draining"`).
   * When provided, replaces `players.length >= minPlayers` as the single source of truth for `HostSession.mayRun`.
   */
  readonly canStart?: () => boolean;
}

interface Peer {
  readonly id: PeerId;
  readonly auth: PeerAuth | undefined;
  readonly link: Link;
  /**
   * `new`: nothing known. `loading`: it gets a state and the input since. `watching`: it has the state. `playing`: it also
   * sends input.
   */
  phase: "new" | "loading" | "watching" | "playing";
  seat: number | undefined;
  /** The first step whose input comes from it. */
  from: number;
  /** The newest step whose hash it was sent. */
  hashedStep: number;
  /** The state it is being sent, until all of it has arrived. */
  transfer: StateTransfer | undefined;
  /** Seconds since a part of the state arrived, while one is on its way. */
  stalledFor: number;
  /** The first step it still needs input for. */
  neededFrom: number;
  /** Seconds since it came, until it plays or watches; later since it fell more than a second behind, until it is back. */
  catchingUpFor: number;
  /** How much of that it waited for a state that was the only one, or for input from more than a second ago. */
  lackedDataFor: number;
  /** When it was sent states because it had diverged. */
  readonly repairs: number[];
}

/** States a client may ask for within a minute. */
const MAX_REPAIRS = 5;
/**
 * How far ahead of the host's step the others get a player's input. Nobody needs more, because the host's own input ends
 * there. What they have not got yet can still be taken back when the player leaves.
 */
const SHARED_AHEAD = MAX_INPUT_DELAY + 1;

class HostSession extends Session {
  private readonly peers = new Map<PeerId, Peer>();
  private readonly playsSeat: boolean;
  private readonly minPlayers: number;
  private readonly maxPeers: number;
  private readonly startStep: number;
  private started = false;
  /** Who had a seat last, to give it back. */
  private readonly lastClient: (string | undefined)[];
  /** Highest accepted `connectionGen` per authoritative `playerId`. */
  private readonly latestGenByPlayer = new Map<string, number>();
  private readonly packer = new ByteWriter();
  /** Bytes of states that may go out now. */
  private stateBudget = 0;
  /** Per seat: the first step whose input nobody else has. */
  private readonly told: number[];
  /** Per seat: seconds of the game that were lost waiting for its input, less half of those that were not. */
  private readonly heldUp: number[];
  private readonly statePause = new StatePause();
  private readonly unsubscribe: () => void;

  constructor(
    app: App,
    private readonly options: HostOptions,
  ) {
    super(app, options);
    if (options.admission && !options.resolvePeerAuth)
      throw new Error("[net] managed admission requires authenticated peers");
    const { seats } = this.config;
    this.playsSeat = options.plays ?? true;
    this.minPlayers = checkedInteger("minPlayers", options.minPlayers ?? 1, 0, seats);
    this.maxPeers = seats + checkedInteger("maxSpectators", options.maxSpectators ?? 4, 0, 64);
    this.startStep = this.timeline.step;
    this.lastClient = Array.from({ length: seats }, () => undefined);
    this.told = this.lastClient.map(() => this.startStep);
    this.heldUp = this.lastClient.map(() => 0);
    if (this.playsSeat) this.ownFrom = this.startStep;
    this.timeline.saveCheckpoint();
    this.unsubscribe = this.attach(options.transport, (event) => this.receive(event));
    options.admission?.bindHost({
      disconnect: (id, reason) => {
        const peer = this.peers.get(id);
        if (peer) this.drop(peer, reason);
      },
    });
  }

  get seat(): number | undefined {
    return this.playsSeat ? 0 : undefined;
  }

  get stats(): SessionStats {
    const times = [...this.peers.values()].flatMap(({ link }) => link.rtt ?? []);
    return this.statsWith(times.length > 0 ? Math.max(...times) : undefined);
  }

  get finalStep(): number {
    return this.timeline.settled;
  }

  /** Seats with a player, the host's own included. */
  get players(): readonly { readonly seat: number; readonly rtt: number | undefined }[] {
    const own = this.playsSeat ? [{ seat: 0, rtt: undefined }] : [];
    const others = [...this.peers.values()].flatMap(({ phase, seat, link }) =>
      phase === "playing" && seat !== undefined ? [{ seat, rtt: link.rtt }] : [],
    );
    return [...own, ...others].sort((a, b) => a.seat - b.seat);
  }

  /** Removes a player. They can join again while the game is open to them. */
  kick(seat: number, reason: string): void {
    const peer = this.playerAt(seat);
    if (peer) this.drop(peer, reason);
  }

  /**
   * Releases a disconnected player's reserved seat so new players may claim it.
   * Returns `false` if the seat is out of range or currently held by a connected peer.
   */
  releaseSeat(seat: number): boolean {
    if (!Number.isInteger(seat) || seat < (this.playsSeat ? 1 : 0) || seat >= this.config.seats) {
      return false;
    }
    for (const peer of this.peers.values()) {
      if (peer.seat === seat) return false;
    }
    if (this.options.admission) return this.options.admission.releaseSeat(seat, "seat released");
    this.lastClient[seat] = undefined;
    return true;
  }

  protected closeTransport(reason: string): void {
    this.unsubscribe();
    this.options.transport.close(reason);
  }

  protected get mayRun(): boolean {
    if (this.options.canStart) {
      const allowed = this.options.canStart();
      if (allowed) this.started = true;
      return allowed;
    }
    this.started ||= this.players.length >= this.minPlayers;
    return this.started;
  }

  protected pace(realSeconds: number): number {
    return realSeconds;
  }

  protected fillEmptySeats(): void {
    const until = this.timeline.step + this.inputDelay + 1;
    for (let seat = this.playsSeat ? 1 : 0; seat < this.config.seats; seat++) {
      if (!this.playerAt(seat)) this.fillEmpty(seat, until);
    }
  }

  protected countWaiting(seats: readonly number[], seconds: number, realSeconds: number): void {
    const isSent = [...this.peers.values()].some(({ transfer }) => transfer?.isWaiting);
    this.statePause.update(seconds, realSeconds, isSent);
    this.heldUp.forEach((before, seat) => {
      const now = seats.includes(seat) ? before + seconds : Math.max(0, before - realSeconds / 2);
      this.heldUp[seat] = now;
      if (now <= this.timeout) return;
      const peer = this.playerAt(seat);
      const isConnection = peer && (this.lacksData(peer) || (peer.link.rtt ?? 0) > 1000);
      this.kick(seat, isConnection ? CONNECTION_TOO_SLOW : "its input did not arrive in time");
    });
  }

  protected update(realSeconds: number): void {
    const seconds = Math.min(realSeconds, 0.25);
    this.stateBudget = Math.min(
      this.stateBudget + seconds * STATE_BYTES_PER_SECOND,
      0.25 * STATE_BYTES_PER_SECOND,
    );
    for (const peer of this.peers.values()) {
      peer.link.silentFor += seconds;
      if (this.isPresent(peer)) peer.catchingUpFor = peer.lackedDataFor = 0;
      else {
        peer.catchingUpFor += seconds;
        if (this.lacksData(peer)) peer.lackedDataFor += seconds;
      }
      peer.stalledFor = peer.transfer?.isWaiting ? peer.stalledFor + seconds : 0;
      if (peer.link.silentFor > this.timeout) this.drop(peer, "timed out");
      else if (peer.stalledFor > this.timeout) this.drop(peer, "stopped receiving the game");
      else if (peer.catchingUpFor > this.config.maxCatchUp) {
        // Otherwise it is the machine that is slow, or it does not want to play.
        const isConnection = peer.lackedDataFor > peer.catchingUpFor / 2;
        this.drop(peer, isConnection ? CONNECTION_TOO_SLOW : "took too long to catch up");
      } else this.sendStateParts(peer);
    }
    if (!this.mayRun) this.sendInputIfDue();
  }

  protected sendInput(): void {
    const { transport } = this.options;
    const { streams } = this.timeline;
    for (const peer of this.peers.values()) {
      if (peer.phase === "new") continue;
      const shared = this.timeline.step + SHARED_AHEAD;
      const endOf = (seat: number) => (seat === peer.seat ? peer.from : shared);
      const tooOld = streams.some((stream, seat) => {
        const from = peer.link.sendFrom(seat, transport.lossy);
        return from < Math.min(stream.end, endOf(seat)) && !stream.has(from);
      });
      if (tooOld) {
        this.drop(peer, CONNECTION_TOO_SLOW);
        continue;
      }
      if (peer.phase !== "loading") this.sendHashes(peer);
      this.sendInputTo(transport, peer.id, peer.link, (seat) => ({ from: 0, end: endOf(seat) }));
      peer.link.sent.forEach((end, seat) => {
        this.told[seat] = Math.max(this.told[seat] as number, end);
      });
    }
  }

  private isPresent({ phase, seat, transfer, neededFrom }: Peer): boolean {
    const hasJoined = phase === "playing" || (phase === "watching" && seat === undefined);
    return hasJoined && !transfer && neededFrom > this.timeline.step - this.stepsPerSecond;
  }

  private lacksData({ transfer, link }: Peer): boolean {
    if (!transfer) return Math.min(...link.acked) < this.timeline.step - this.stepsPerSecond;
    // With several, it is not known whose line is slow, and trying again can help.
    return [...this.peers.values()].filter((peer) => peer.transfer).length === 1;
  }

  private playerAt(seat: number): Peer | undefined {
    for (const peer of this.peers.values()) {
      if (peer.seat === seat && peer.phase === "playing") return peer;
    }
    return undefined;
  }

  private fillEmpty(seat: number, until: number): void {
    const stream = this.timeline.streams[seat] as InputStream;
    const empty = new Uint8Array(stream.entryBytes);
    while (stream.end < until) stream.push(empty);
  }

  private receive(event: TransportEvent): void {
    switch (event.type) {
      case "connect":
        this.connected(event.peer);
        return;
      case "disconnect":
        this.forget(event.peer, event.reason);
        return;
      case "close":
        this.close(event.reason);
        return;
      case "message": {
        const peer = this.peers.get(event.peer);
        if (!peer) return;
        try {
          peer.link.accept(event.bytes, this.clock.now());
          this.read(peer, new ByteReader(event.bytes));
        } catch (error) {
          if (!(error instanceof MalformedMessage)) throw error;
          this.drop(peer, `broke the protocol: ${error.message}`);
        }
      }
    }
  }

  private validateAuth(auth: PeerAuth): string | undefined {
    if (!auth.playerId) return "invalid peer auth: empty playerId";
    if (auth.role !== "player" && auth.role !== "spectator")
      return "invalid peer auth: invalid role";
    if (!Number.isInteger(auth.connectionGen) || auth.connectionGen < 0) {
      return "invalid peer auth: invalid connectionGen";
    }
    if (auth.seat !== undefined) {
      if (auth.role === "spectator") return "spectators cannot take a seat";
      const minSeat = this.playsSeat ? 1 : 0;
      if (!Number.isInteger(auth.seat) || auth.seat < minSeat || auth.seat >= this.config.seats) {
        return "invalid peer auth: seat out of range";
      }
    }
    return undefined;
  }

  private findAuthoritativeSeat(
    auth: PeerAuth,
    replacing?: Peer,
  ): { readonly seat: number } | { readonly refusal: string } {
    const taken = new Set<number>();
    for (const peer of this.peers.values()) {
      if (peer !== replacing && peer.seat !== undefined) taken.add(peer.seat);
    }
    if (this.playsSeat) taken.add(0);
    if (auth.seat !== undefined) {
      if (taken.has(auth.seat)) return { refusal: "seat is taken by another player" };
      const owner = this.lastClient[auth.seat];
      if (owner !== undefined && owner !== auth.playerId) {
        return { refusal: "seat is reserved for another player" };
      }
      return { seat: auth.seat };
    }
    // Authoritative mode never steals another disconnected player's reserved seat via `free[0]`.
    const own = this.lastClient.findIndex(
      (owner, seat) => !taken.has(seat) && owner === auth.playerId,
    );
    const empty = this.lastClient.findIndex(
      (owner, seat) => !taken.has(seat) && owner === undefined,
    );
    const seat = own !== -1 ? own : empty !== -1 ? empty : undefined;
    if (seat === undefined) return { refusal: "every seat is taken" };
    return { seat };
  }

  private connected(id: PeerId): void {
    if (this.peers.has(id)) return;
    const { transport, resolvePeerAuth, admission } = this.options;
    if (!resolvePeerAuth) {
      if (this.peers.size >= this.maxPeers) return transport.disconnect(id, "the game is full");
      this.addPeer(id);
      return;
    }
    const auth = resolvePeerAuth(id);
    if (!auth) return transport.disconnect(id, "unauthorized");
    if (admission && !admission.attach(auth, id)) return transport.disconnect(id, "unauthorized");
    const accepted =
      this.validateAuth(auth) ??
      (admission ? admission.promotePending(auth, id) : this.reserveConnection(auth));
    if (!accepted || typeof accepted === "string") {
      admission?.disconnected(auth, id);
      return transport.disconnect(id, accepted ?? "unauthorized");
    }

    // The new peer owns the seat before closing the old socket can reenter this session.
    this.addPeer(id, auth, accepted.seat);
    accepted.publish?.();
    if (accepted.previousPeer !== undefined) {
      const previous = this.peers.get(accepted.previousPeer);
      if (previous) this.drop(previous, "connected again");
    }
  }

  /** A standalone host manages its own reservations and connection generations. */
  private reserveConnection(auth: PeerAuth) {
    const latest = this.latestGenByPlayer.get(auth.playerId);
    if (latest !== undefined && auth.connectionGen <= latest) return "stale connection generation";
    const existing = [...this.peers.values()].find((p) => p.auth?.playerId === auth.playerId);
    let seat: number | undefined;
    if (auth.role === "spectator") {
      const spectators = [...this.peers.values()].filter(
        (p) =>
          p !== existing &&
          (p.auth ? p.auth.role === "spectator" : p.phase !== "new" && p.seat === undefined),
      ).length;
      if (spectators >= this.maxPeers - this.config.seats) return "there are enough spectators";
    } else {
      const result = this.findAuthoritativeSeat(auth, existing);
      if ("refusal" in result) return result.refusal;
      seat = result.seat;
    }
    const reserved = auth.role === "player" && this.lastClient.includes(auth.playerId);
    if (!existing && !reserved && this.peers.size >= this.maxPeers) return "the game is full";
    this.latestGenByPlayer.set(auth.playerId, auth.connectionGen);
    return { seat, previousPeer: existing?.id, publish: undefined };
  }

  private addPeer(id: PeerId, auth?: PeerAuth, assignedSeat?: number) {
    const messagesPerSecond = (4 * 1000) / this.stepMs + STATE_PARTS_PER_SECOND;
    this.peers.set(id, {
      id,
      auth,
      link: new Link(this.config.seats, messagesPerSecond, this.clock.now()),
      phase: "new",
      seat: assignedSeat,
      from: Infinity,
      hashedStep: -1,
      transfer: undefined,
      stalledFor: 0,
      neededFrom: 0,
      catchingUpFor: 0,
      lackedDataFor: 0,
      repairs: [],
    });
  }

  private read(peer: Peer, r: ByteReader): void {
    const type = r.u8();
    if (peer.phase === "new") {
      if (type !== Message.hello) throw new MalformedMessage("it did not introduce itself");
      const hello = readHello(r);
      const refusal = typeof hello === "string" ? hello : this.welcome(peer, hello);
      if (refusal) this.drop(peer, refusal);
      return;
    }
    switch (type) {
      case Message.arrived: {
        const bytes = r.u32();
        r.end();
        const { transfer } = peer;
        if (!transfer) throw new MalformedMessage("no state is on its way");
        if (transfer.confirm(bytes, this.clock.now())) peer.stalledFor = 0;
        if (!transfer.hasArrived) return;
        peer.transfer = undefined;
        if (peer.phase === "loading") peer.phase = "watching";
        return;
      }
      case Message.ready:
        r.end();
        if (peer.phase !== "watching" || peer.seat === undefined) {
          throw new MalformedMessage("it cannot start playing");
        }
        this.start(peer, peer.seat);
        return;
      case Message.diverged: {
        const step = r.u32();
        r.end();
        this.repair(peer, step);
        return;
      }
      case Message.input: {
        const neededFrom = this.receiveInput(r, peer.link, {
          mayWrite: (seat) => seat === peer.seat && peer.phase === "playing",
          allowEmpty: false,
          limit: () => this.timeline.step + MAX_AHEAD,
        });
        peer.neededFrom = neededFrom ?? peer.neededFrom;
        return;
      }
      default:
        throw new MalformedMessage(`unknown message ${type}`);
    }
  }

  private welcome(peer: Peer, hello: Hello): string | undefined {
    if (hello.fingerprint !== this.config.fingerprint) {
      const received =
        /^(?:raw|v[0-9]{1,3}):[0-9]{1,4}:[a-f0-9]{1,8}(?=\/)/.exec(hello.fingerprint)?.[0] ??
        "unknown";
      if (received === this.config.inputLayout)
        return "another version of the game or different options";
      return `expected ${this.config.inputLayout}, received ${received}; use a matching input layout`;
    }
    if (!this.app.options.rollback && this.timeline.step !== this.startStep) {
      return "the game has started; joining later needs createApp({ rollback: true })";
    }
    if (!peer.auth) {
      // It lost its connection and came back before we noticed.
      for (const other of this.peers.values()) {
        if (other !== peer && other.seat !== undefined) {
          if (this.lastClient[other.seat] === hello.client) this.drop(other, "connected again");
        }
      }
      if (!hello.spectator) {
        peer.seat = this.freeSeat(hello.client);
        if (peer.seat === undefined) return "every seat is taken";
        this.lastClient[peer.seat] = hello.client;
      } else if (this.spectators() >= this.maxPeers - this.config.seats) {
        return "there are enough spectators";
      }
    } else if (!this.options.admission) {
      const refusal = this.assignAuthoritativeRole(peer, peer.auth);
      if (refusal) return refusal;
    }
    const state = this.timeline.finalCheckpoint();
    if (!state) throw new Error("[net] the host has no final checkpoint");
    peer.phase = "loading";
    peer.link.resetStreams(state.step);
    peer.neededFrom = state.step;
    const seat = peer.seat ?? NO_SEAT;
    if (!this.sendReliable(peer, this.writer.reset().u8(Message.welcome).u8(seat).bytes()))
      return undefined;
    this.sendState(peer, state);
    return undefined;
  }

  private assignAuthoritativeRole(peer: Peer, auth: PeerAuth): string | undefined {
    if (auth.role === "spectator") {
      if (this.spectators() >= this.maxPeers - this.config.seats) {
        return "there are enough spectators";
      }
      peer.seat = undefined;
      return undefined;
    }
    let seat = peer.seat;
    if (seat === undefined) {
      const seatResult = this.findAuthoritativeSeat(auth, peer);
      if ("refusal" in seatResult) return seatResult.refusal;
      seat = seatResult.seat;
    }
    const previous = this.lastClient.indexOf(auth.playerId);
    if (previous !== -1 && previous !== seat) {
      const previousTaken = [...this.peers.values()].some((p) => p !== peer && p.seat === previous);
      if (!previousTaken) this.lastClient[previous] = undefined;
    }
    peer.seat = seat;
    this.lastClient[seat] = auth.playerId;
    return undefined;
  }

  private spectators(): number {
    let count = 0;
    for (const { phase, seat } of this.peers.values()) {
      if (phase !== "new" && seat === undefined) count++;
    }
    return count;
  }

  /** The seat this client had, else one nobody had yet, else any free one. */
  private freeSeat(client: string): number | undefined {
    const taken = new Set([...this.peers.values()].map((p) => p.seat));
    if (this.playsSeat) taken.add(0);
    const free = this.lastClient.flatMap((last, seat) => (taken.has(seat) ? [] : [{ last, seat }]));
    return (
      free.find((s) => s.last === client) ??
      free.find((s) => s.last === undefined) ??
      free[0]
    )?.seat;
  }

  /** Picks the step from which the client has control: late enough that its first input arrives in time. */
  private start(peer: Peer, seat: number): void {
    const stream = this.timeline.streams[seat] as InputStream;
    if (this.started) {
      const roundTrip = Math.ceil(Math.min(peer.link.rtt ?? 200, 1000) / this.stepMs);
      this.fillEmpty(seat, this.timeline.step + this.inputDelay + roundTrip + 4);
    }
    // Without a step in between, the newcomer would take over what belongs to the player before them.
    if (stream.at(stream.end - 1)[0] === 1) this.fillEmpty(seat, stream.end + 1);
    this.heldUp[seat] = 0;
    peer.phase = "playing";
    peer.from = stream.end;
    const message = this.writer.reset().u8(Message.start).u32(peer.from);
    if (!this.sendReliable(peer, message.bytes())) return;
    log.info("Player {seat} joined at step {step}", { seat, step: peer.from });
    this.emit({ type: "join", seat });
  }

  private repair(peer: Peer, step: number): void {
    if (peer.transfer) throw new MalformedMessage("a state is on its way");
    const now = this.clock.now();
    peer.repairs.push(now);
    while (now - (peer.repairs[0] ?? now) > 60_000) peer.repairs.shift();
    if (peer.repairs.length > MAX_REPAIRS) {
      this.drop(peer, "keeps computing a different game");
      return;
    }
    const state = this.timeline.finalCheckpoint(step) ?? this.timeline.finalCheckpoint();
    if (!state) throw new Error("[net] the host has no final checkpoint");
    log.warn("Seat {seat} computed another state for step {step}", { seat: peer.seat, step });
    this.sendState(peer, state);
    this.emit({ type: "desync", desync: { step, lastEqualStep: -1, differences: undefined } });
  }

  private sendState(peer: Peer, { step, hash, bytes }: Checkpoint): void {
    const packed = packZeros(bytes, this.packer).slice();
    peer.transfer = new StateTransfer(packed);
    peer.hashedStep = step;
    const previous = this.timeline.streams.map((stream) => stream.at(step - 1));
    writeState(this.writer.reset(), {
      step,
      hash,
      stateBytes: bytes.length,
      packedBytes: packed.length,
      previous,
    });
    this.sendReliable(peer, this.writer.bytes());
  }

  private sendStateParts(peer: Peer): void {
    const { transfer } = peer;
    if (!transfer || this.statePause.isOn) return;
    const now = this.clock.now();
    for (const other of this.peers.values()) {
      if (other !== peer && other.transfer?.goesBefore(transfer, now)) return;
    }
    while (this.stateBudget > 0 && !this.options.transport.isBackpressured?.(peer.id)) {
      const part = transfer.next(now);
      if (!part) return;
      const message = this.writer.reset().u8(Message.stateChunk).raw(part);
      if (!this.sendReliable(peer, message.bytes())) return;
      this.stateBudget -= part.length;
    }
  }

  private sendHashes(peer: Peer): void {
    const checkpoints = this.timeline.finalCheckpointsAfter(peer.hashedStep);
    if (checkpoints.length === 0) return;
    const w = this.writer.reset().u8(Message.hashes).u8(checkpoints.length);
    for (const { step, hash } of checkpoints) {
      w.u32(step).u32(hash);
    }
    if (this.sendReliable(peer, w.bytes())) peer.hashedStep = checkpoints.at(-1)!.step;
  }

  private sendReliable(peer: Peer, bytes: Uint8Array) {
    const result = this.options.transport.send(peer.id, bytes, true);
    if (result === "closed" || result === "dropped") {
      this.drop(peer, "reliable send declined");
      return false;
    }
    return this.peers.get(peer.id) === peer;
  }

  private drop(peer: Peer, reason: string): void {
    this.options.transport.disconnect(peer.id, reason);
    this.forget(peer.id, reason);
  }

  private forget(id: PeerId, reason: string): void {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    log.info("Peer {peer} in seat {seat} is gone: {reason}", { peer: id, seat: peer.seat, reason });
    try {
      if (peer.phase === "playing" && peer.seat !== undefined) {
        // The seat is empty from the first step on that nobody has computed or got input for.
        const { streams, step } = this.timeline;
        streams[peer.seat]?.cut(Math.max(step, this.told[peer.seat] as number));
        this.emit({ type: "leave", seat: peer.seat, reason });
      }
    } finally {
      // The last disconnect can synchronously settle a draining room and dispose its World.
      if (peer.auth) this.options.admission?.disconnected(peer.auth, id);
    }
  }
}

export type { HostSession };

/**
 * Opens the App's game to others, from its current state on, tied to the caller's `Scope`.
 * Closing the `Scope` closes the session and transport cleanly.
 */
export const hostGame = Effect.fn("Net.hostGame")(function* (
  app: App,
  options: HostOptions,
): Effect.fn.Return<HostSession, NetSessionError, Scope.Scope> {
  return yield* Effect.acquireRelease(
    Effect.try({
      try: () => new HostSession(app, options),
      catch: (cause) =>
        new NetSessionError({
          operation: "host",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    }),
    (session) => Effect.sync(() => session.close("the session scope closed")),
  );
});
