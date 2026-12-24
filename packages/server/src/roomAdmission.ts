import type { HostSession, PeerAuth, PeerId, WorldAdmission, WorldHost } from "@takten/net";
import {
  InvalidRoomTransitionError,
  RoomCapacityError,
  RoomPolicyError,
  TicketError,
} from "./errors";
import {
  applyRoomTransition,
  checkRoomPolicySync,
  countConnectedPlayers,
  findFirstFreeSeat,
  findPlayerSeat,
  isValidRoomSeat,
  type RoomState,
} from "./roomState";
import type { ExpectedTicketFence, JoinTicketPayload } from "./tickets";
import type { ServerRoomTransport } from "./wsTransport";

export type RoomStartPolicy =
  | {
      readonly start?: "open";
      readonly autoStartAtPlayers?: number;
      readonly minimumPlayers?: never;
    }
  | {
      readonly start: "ready";
      readonly minimumPlayers: number;
      /** The owner authorizes automatic freeze as soon as enough complete groups are ready. */
      readonly startWhenReady?: boolean;
      readonly autoStartAtPlayers?: never;
    };

export interface BoundPlayer {
  readonly playerId: string;
  readonly seat: number;
  readonly peer: PeerId;
  readonly connectionGen: number;
  readonly controlGen: number;
}

export type SeatChange =
  | { readonly kind: "joined" | "replaced" | "resumed"; readonly player: BoundPlayer }
  | { readonly kind: "lost"; readonly player: BoundPlayer; readonly graceUntilMs: number }
  | { readonly kind: "released"; readonly seat: number; readonly controlGen: number };

export interface FrozenRoster {
  readonly players: readonly BoundPlayer[];
  readonly vacantSeats: readonly number[];
}

export interface MatchSeats {
  readonly roster: () => FrozenRoster | undefined;
  readonly onControlChange: (consume: (event: SeatChange) => void) => () => void;
  readonly observe: (seat: number) => boolean;
  readonly activate: (seat: number) => boolean;
  readonly retire: (seat: number) => boolean;
}

export interface RoomAllocation {
  readonly region: string;
  readonly build: string;
  readonly compatibility: string;
}

/** Server-resolved membership. No credentials are shared by the group. */
export interface AuthorizedGroup extends RoomAllocation {
  readonly requestId: string;
  readonly revision: number;
  readonly members: readonly string[];
  /** A single-player match request may retry after Welcome until its original deadline. */
  readonly retainOnDisconnect?: boolean;
}

export interface GroupReservation {
  readonly roomId: string;
  readonly expiresAtMs: number;
}

interface Group extends GroupReservation {
  readonly request: AuthorizedGroup;
  readonly seats: ReadonlyMap<string, number>;
}

interface Claim {
  readonly auth: PeerAuth;
  readonly ticket: JoinTicketPayload;
  readonly until: number;
  peer?: PeerId;
}

interface RoomFenceBinding extends Required<Omit<ExpectedTicketFence, "allowUnboundV1Ticket">> {
  readonly roomInstanceId: string;
  readonly matchId: string;
  readonly allowUnboundV1Ticket: boolean;
}

interface AdmissionOptions {
  readonly roomId: string;
  readonly fence: RoomFenceBinding;
  readonly initialState: Extract<RoomState, { phase: "creating" }>;
  readonly initialNowMs: number;
  /** Only tickets issued by this manager share the room's connection counter. */
  readonly ticketOrder: "connectionGen" | "iat";
  readonly startPolicy: RoomStartPolicy;
  readonly allocation?: RoomAllocation;
  readonly now: () => number;
  readonly gracePeriodMs: number;
}

type AdmissionError =
  RoomPolicyError | RoomCapacityError | InvalidRoomTransitionError | TicketError;
type AdmissionResult =
  | { readonly ok: false; readonly status: number; readonly error: AdmissionError }
  | {
      readonly ok: true;
      readonly assignedSeat: number | undefined;
      readonly auth: PeerAuth;
      readonly connectionGen: number;
    };

export class RoomAdmissionController implements WorldAdmission {
  state: RoomState;
  lastKnownNowMs: number;
  private readonly pending = new Map<string, Claim>();
  private readonly ticketFloors = new Map<string, number>();
  private readonly generations = new Map<string, number>();
  private readonly controls = new Map<number, number>();
  private readonly readyPeers = new Set<PeerId>();
  private readonly grants = new Map<string, Set<string>>();
  private readonly groups = new Map<string, Group>();
  private readonly members = new Map<string, Group>();
  private readonly listeners = new Set<(event: SeatChange) => void>();
  private frozen?: FrozenRoster;
  private transport!: ServerRoomTransport;
  private host!: HostSession | WorldHost;
  private onStart?: () => void;
  private onAllLeft?: () => void;

  constructor(private readonly options: AdmissionOptions) {
    this.state = options.initialState;
    this.lastKnownNowMs = options.initialNowMs;
  }

  readonly seats: MatchSeats = {
    roster: () => this.frozen,
    onControlChange: (consume) => {
      this.listeners.add(consume);
      return () => this.listeners.delete(consume);
    },
    observe: (seat) => this.changeLife(seat, "observing"),
    activate: (seat) => this.changeLife(seat, "active"),
    retire: (seat) => this.changeLife(seat, "retired"),
  };

  private changeLife(seat: number, life: "observing" | "active" | "retired") {
    this.sweep();
    if (
      !this.frozen ||
      (this.state.phase !== "running" && this.state.phase !== "draining") ||
      !this.state.seats.has(seat) ||
      !("setSeatLife" in this.host)
    )
      return false;
    const current = this.state.seats.get(seat)!;
    if (
      checkRoomPolicySync(this.state.roomId, this.state.policy, current.playerId, "join_player")
    ) {
      this.revoke(current.playerId, "authorization revoked");
      return false;
    }
    return this.host.setSeatLife(seat, life);
  }

  get fence() {
    return this.options.fence;
  }

  verifyTicketFence(payload: JoinTicketPayload) {
    const fence = this.fence;
    const unbound = fence.allowUnboundV1Ticket && payload.fenceBound === false;
    if (
      payload.roomId !== this.options.roomId ||
      payload.matchId !== fence.matchId ||
      payload.roomInstanceId !== fence.roomInstanceId ||
      payload.roomIncarnation !== fence.roomIncarnation ||
      (!unbound && (payload.fenceBound !== true || payload.fenceEpoch !== fence.fenceEpoch)) ||
      payload.ownerServerId !== fence.ownerServerId ||
      payload.ownerGen !== fence.ownerGen
    )
      return new TicketError({ reason: "wrong_instance", detail: "join ticket fence mismatch" });
    return undefined;
  }

  nextGeneration(playerId: string) {
    return (this.generations.get(playerId) ?? 0) + 1;
  }

  controlGeneration(seat: number, advance: boolean) {
    const gen = (this.controls.get(seat) ?? 0) + Number(advance);
    if (advance) this.controls.set(seat, gen);
    return gen;
  }

  private emit(change: SeatChange) {
    for (const consume of this.listeners) consume(change);
  }

  private bound(seat: number): BoundPlayer | undefined {
    if (this.state.phase === "closed") return;
    const entry = this.state.seats.get(seat);
    if (entry?.status !== "connected") return;
    const { playerId, peer, connectionGen } = entry;
    return Object.freeze({
      playerId,
      peer,
      connectionGen,
      seat,
      controlGen: this.controlGeneration(seat, false),
    });
  }

  ready(peer: PeerId) {
    const state = this.state;
    if (state.phase === "closed" || state.phase === "settling") return false;
    for (const seat of state.seats.values()) {
      if (seat.status === "connected" && seat.peer === peer) {
        if (state.phase === "waiting") {
          this.readyPeers.add(peer);
          const policy = this.options.startPolicy;
          if (
            policy.start === "ready" &&
            policy.startWhenReady &&
            this.readyPeers.size >= policy.minimumPlayers
          )
            this.start(state.policy.ownerId);
        }
        return true;
      }
    }
    return false;
  }

  canPlace() {
    return (
      this.state.phase !== "settling" &&
      this.state.phase !== "closed" &&
      (this.options.startPolicy.start !== "ready" || !!this.frozen)
    );
  }

  private capacity(reason: string) {
    return new RoomCapacityError({ roomId: this.options.roomId, reason });
  }

  private occupied(except?: string) {
    const seats = new Set<number>();
    for (const [id, group] of this.members) if (id !== except) seats.add(group.seats.get(id)!);
    for (const { auth } of this.pending.values())
      if (auth.playerId !== except && auth.seat !== undefined) seats.add(auth.seat);
    return seats;
  }

  hasVacancy(allocation: RoomAllocation) {
    const own = this.options.allocation;
    if (
      this.state.phase !== "waiting" ||
      !own ||
      own.region !== allocation.region ||
      own.build !== allocation.build ||
      own.compatibility !== allocation.compatibility
    )
      return false;
    const occupied = this.occupied();
    return findFirstFreeSeat(this.state, (seat) => occupied.has(seat)) !== undefined;
  }

  ticketDeadline(playerId: string) {
    const seat = findPlayerSeat(this.state, playerId);
    return Math.min(
      this.members.get(playerId)?.expiresAtMs ?? Infinity,
      seat?.status === "disconnected" ? seat.graceUntilMs : Infinity,
      this.state.phase === "draining" ? this.state.drainDeadlineMs : Infinity,
    );
  }

  group(requestId: string) {
    return this.groups.get(requestId);
  }
  holds(id: string) {
    return (
      this.members.has(id) ||
      this.pending.has(id) ||
      !!findPlayerSeat(this.state, id) ||
      (this.state.phase !== "closed" && this.state.spectators.has(id))
    );
  }

  reserveGroup(request: AuthorizedGroup, now: number): GroupReservation | undefined {
    const { allocation, startPolicy, roomId } = this.options;
    const state = this.state;
    if (
      state.phase !== "waiting" ||
      startPolicy.start !== "ready" ||
      !allocation ||
      allocation.build !== request.build ||
      allocation.region !== request.region ||
      allocation.compatibility !== request.compatibility ||
      request.members.length > state.maxPlayers
    )
      return;
    const occupied = this.occupied();
    const seats = new Map<string, number>();
    for (const id of request.members) {
      if (checkRoomPolicySync(roomId, state.policy, id, "join_player")) return;
      const seat = findFirstFreeSeat(state, (n) => occupied.has(n));
      if (seat === undefined) return;
      occupied.add(seat);
      seats.set(id, seat);
    }
    const expiresAtMs = now + 30_000;
    const group = {
      request: { ...request, members: [...request.members] },
      seats,
      roomId,
      expiresAtMs,
    };
    this.groups.set(request.requestId, group);
    for (const id of seats.keys()) this.members.set(id, group);
    return { roomId, expiresAtMs };
  }

  cancelGroup(requestId: string) {
    const group = this.groups.get(requestId);
    if (!group) return false;
    this.groups.delete(requestId);
    for (const id of group.seats.keys()) this.members.delete(id);
    // Retire the complete group before a close or seat listener can attempt a start.
    const retired = [...group.seats.keys()].map((id) => this.remove(id));
    for (const entry of retired) this.finishRemoval(entry, "reservation cancelled");
    return true;
  }

  ticketSeat(playerId: string, role: PeerAuth["role"], requestId?: string) {
    const group = this.members.get(playerId);
    if (
      (requestId !== undefined || group) &&
      (!group || group.request.requestId !== requestId || role !== "player")
    )
      return this.capacity("no matching group reservation");
    const seat = findPlayerSeat(this.state, playerId)?.seat;
    if (this.frozen && (role !== "player" || seat === undefined))
      return this.capacity("roster is frozen");
    if (this.options.allocation && !this.frozen && !group)
      return this.capacity("group reservation required");
    return group?.seats.get(playerId) ?? (role === "player" ? seat : undefined);
  }

  recordGrant(payload: JoinTicketPayload) {
    if (!this.frozen && !this.members.has(payload.playerId)) return;
    const grants = this.grants.get(payload.playerId) ?? new Set<string>();
    // Limit outstanding retries for a seat. Promotion retires competing grants.
    if (grants.size >= 8) grants.delete(grants.values().next().value!);
    grants.add(payload.jti);
    this.grants.set(payload.playerId, grants);
  }

  previewAdmission(payload: JoinTicketPayload, now: number): AdmissionResult {
    this.sweep(now);
    const { playerId, role } = payload;
    const { roomId } = this.options;
    const state = this.state;
    const fenceError = this.verifyTicketFence(payload);
    if (fenceError) return { ok: false, status: 401, error: fenceError };
    const reject = (reason: string): AdmissionResult => ({
      ok: false,
      status: 409,
      error: this.capacity(reason),
    });
    if (state.phase === "settling" || state.phase === "closed" || state.phase === "creating")
      return reject("room unavailable");
    const policy = checkRoomPolicySync(
      roomId,
      state.policy,
      playerId,
      role === "player" ? "join_player" : "join_spectator",
    );
    if (policy) return { ok: false, status: 403, error: policy };
    const existing = findPlayerSeat(state, playerId);
    if (
      payload.exp <= now ||
      (state.phase === "draining" &&
        (!existing || role !== "player" || now >= state.drainDeadlineMs))
    )
      return reject("admission expired or draining");
    const group = this.members.get(playerId);
    if (
      (this.frozen || this.options.allocation) &&
      (role !== "player" ||
        (!this.grants.get(playerId)?.has(payload.jti) &&
          this.pending.get(playerId)?.ticket !== payload) ||
        (this.frozen
          ? !existing || existing.seat !== payload.seat
          : !group || group.seats.get(playerId) !== payload.seat))
    )
      return reject("no current entry grant");
    const floor = this.ticketFloors.get(playerId);
    if (floor !== undefined && payload[this.options.ticketOrder] < floor)
      return reject("revoked entry grant");
    let seat: number | undefined;
    if (role === "player") {
      const reserved = group?.seats.get(playerId);
      if (existing && payload.seat !== undefined && existing.seat !== payload.seat)
        return reject("seat mismatch");
      const occupied = this.occupied(playerId);
      seat =
        existing?.seat ??
        reserved ??
        payload.seat ??
        this.pending.get(playerId)?.auth.seat ??
        findFirstFreeSeat(state, (n) => occupied.has(n));
      if (
        seat === undefined ||
        !isValidRoomSeat(state, seat) ||
        occupied.has(seat) ||
        (!existing && state.seats.has(seat))
      )
        return reject("no available player seat");
    } else {
      const spectators = new Set(state.spectators.keys());
      for (const { auth } of this.pending.values())
        if (auth.role === "spectator") spectators.add(auth.playerId);
      spectators.add(playerId);
      if (payload.seat !== undefined || spectators.size > state.maxSpectators)
        return reject("no available spectator place");
    }
    const connectionGen = this.nextGeneration(playerId);
    const auth = Object.freeze({
      playerId,
      role,
      connectionGen,
      ...(seat !== undefined && { seat }),
    });
    return { ok: true, assignedSeat: seat, connectionGen, auth };
  }

  admitTicketPayload(payload: JoinTicketPayload, now: number): AdmissionResult {
    const result = this.previewAdmission(payload, now);
    if (!result.ok) return result;
    const { auth } = result;
    const id = auth.playerId;
    const previous = this.pending.get(id);
    const until = Math.min(now + 5000, payload.exp, this.members.get(id)?.expiresAtMs ?? Infinity);
    this.generations.set(id, auth.connectionGen);
    this.pending.set(id, { auth, ticket: payload, until });
    if (previous) this.cancelPending(previous, "superseded pending handshake");
    return result;
  }

  private cancelPending(claim: Claim, reason: string) {
    if (claim.peer === undefined) return;
    if ("cancelPending" in this.host) this.host.cancelPending(claim.peer, claim.auth, reason);
    else this.transport.disconnect(claim.peer, reason);
  }

  get hasPending() {
    return this.pending.size > 0;
  }

  releasePendingUpgrade(auth: PeerAuth) {
    if (this.pending.get(auth.playerId)?.auth !== auth) return;
    this.pending.delete(auth.playerId);
    const group = this.members.get(auth.playerId);
    if (group && !findPlayerSeat(this.state, auth.playerId))
      this.cancelGroup(group.request.requestId);
  }

  attach(auth: PeerAuth, peer: PeerId) {
    this.sweep();
    const claim = this.pending.get(auth.playerId);
    if (!claim || claim.auth !== auth || claim.peer !== undefined) return false;
    claim.peer = peer;
    return true;
  }

  promotePending(auth: PeerAuth, peer: PeerId) {
    const { playerId, role, seat, connectionGen } = auth;
    const claim = this.pending.get(playerId);
    if (!claim || claim.auth !== auth || peer !== claim.peer) return;
    const nowMs = this.options.now();
    const check = this.previewAdmission(claim.ticket, nowMs);
    if (
      !check.ok ||
      check.assignedSeat !== seat ||
      this.pending.get(playerId) !== claim ||
      this.generations.get(playerId) !== connectionGen
    )
      return;
    const prior = findPlayerSeat(this.state, playerId);
    const joined = applyRoomTransition(
      this.state,
      role === "player"
        ? { type: "player_joined", playerId, peer, connectionGen, requiredSeat: seat!, nowMs }
        : { type: "spectator_joined", playerId, peer, connectionGen, nowMs },
    );
    if (!joined.ok) return;
    this.pending.delete(playerId);
    this.grants.delete(playerId);
    this.state = joined.state;
    if (prior?.status === "connected") this.readyPeers.delete(prior.peer);
    let change: SeatChange | undefined;
    if (seat !== undefined) {
      this.controlGeneration(seat, true);
      change = {
        kind: !prior ? "joined" : prior.status === "connected" ? "replaced" : "resumed",
        player: this.bound(seat)!,
      };
    } else if (prior) {
      change = {
        kind: "released",
        seat: prior.seat,
        controlGen: this.controlGeneration(prior.seat, false),
      };
    }
    const threshold = this.options.startPolicy.autoStartAtPlayers;
    const auto =
      this.state.phase === "waiting" &&
      threshold !== undefined &&
      countConnectedPlayers(this.state) >= threshold;
    if (auto) {
      const started = applyRoomTransition(this.state, { type: "start", nowMs });
      if (started.ok) this.state = started.state;
    }
    return () => {
      if (auto) this.onStart?.();
      if (change) this.emit(change);
    };
  }

  start(actorId: string) {
    this.sweep();
    const state = this.state;
    if (state.phase !== "waiting")
      return new InvalidRoomTransitionError({
        roomId: state.roomId,
        from: state.phase,
        event: "start",
        detail: "room is not waiting",
      });
    const denied = checkRoomPolicySync(state.roomId, state.policy, actorId, "start");
    if (denied) return denied;
    const nowMs = this.lastKnownNowMs;
    const policy = this.options.startPolicy;
    let waiting = state;
    const excluded: number[] = [];
    if (policy.start === "ready") {
      const eligible = new Map<number, BoundPlayer>();
      for (const { seat } of state.seats.values()) {
        const player = this.bound(seat);
        if (
          player &&
          this.readyPeers.has(player.peer) &&
          !checkRoomPolicySync(state.roomId, state.policy, player.playerId, "join_player")
        )
          eligible.set(seat, player);
      }
      for (const { seats } of this.groups.values()) {
        if ([...seats.values()].some((seat) => !eligible.has(seat)))
          for (const seat of seats.values()) eligible.delete(seat);
      }
      if (eligible.size < policy.minimumPlayers) return this.capacity("not enough ready players");
      const seats = new Map(state.seats);
      for (const seat of seats.keys()) {
        if (eligible.has(seat)) continue;
        seats.delete(seat);
        excluded.push(seat);
      }
      const vacantSeats = [];
      for (let seat = 1; seat <= state.maxPlayers; seat++)
        if (!eligible.has(seat)) vacantSeats.push(seat);
      this.frozen = Object.freeze({
        players: Object.freeze([...eligible.values()].sort((a, b) => a.seat - b.seat)),
        vacantSeats: Object.freeze(vacantSeats),
      });
      waiting = { ...state, seats, spectators: new Map() };
    }
    const started = applyRoomTransition(waiting, { type: "start", nowMs });
    if (!started.ok) return started.error;
    this.state = started.state;
    if (this.frozen) {
      this.clearReservations();
      for (const seat of excluded) this.release(seat, "not ready");
      for (const { peer } of state.spectators.values())
        this.transport.disconnect(peer, "match started");
    }
    this.readyPeers.clear();
    this.onStart?.();
    return this.state;
  }

  clearReservations() {
    const pending = [...this.pending.values()];
    this.pending.clear();
    this.groups.clear();
    this.members.clear();
    this.grants.clear();
    if (this.state.phase === "settling") return;
    for (const claim of pending) this.cancelPending(claim, "reservation retired");
  }

  private release(seat: number, reason: string) {
    if (this.options.initialState.firstSeat === 0) this.host.kick(seat, reason);
    this.host.releaseSeat(seat, reason);
    this.emit({ kind: "released", seat, controlGen: this.controlGeneration(seat, false) });
  }

  revoke(id: string, reason: string) {
    const group = this.members.get(id);
    if (group) {
      this.cancelGroup(group.request.requestId);
      return;
    }
    this.finishRemoval(this.remove(id), reason);
  }

  private remove(id: string) {
    const state = this.state;
    if (state.phase === "closed") return;
    const pending = this.pending.get(id);
    const seat = findPlayerSeat(state, id);
    const spectator = state.spectators.get(id);
    this.pending.delete(id);
    this.grants.delete(id);
    const next = this.nextGeneration(id);
    this.generations.set(id, next);
    // A delayed sweep must still accept external tickets issued since grace ended.
    const revokedAtMs =
      seat?.status === "disconnected"
        ? Math.min(seat.graceUntilMs, this.lastKnownNowMs)
        : this.lastKnownNowMs;
    this.ticketFloors.set(
      id,
      this.options.ticketOrder === "connectionGen" ? next + 1 : revokedAtMs,
    );
    if (seat) {
      if (seat.status === "connected") this.readyPeers.delete(seat.peer);
      const released = applyRoomTransition(state, {
        type: "seat_released",
        seat: seat.seat,
        nowMs: this.lastKnownNowMs,
      });
      if (released.ok) this.state = released.state;
    } else if (spectator) {
      const removed = applyRoomTransition(state, {
        type: "peer_disconnected",
        peer: spectator.peer,
        graceMs: 0,
        nowMs: this.lastKnownNowMs,
      });
      if (removed.ok) this.state = removed.state;
    }
    return { pending, seat: seat?.seat, spectator: spectator?.peer };
  }

  private finishRemoval(entry: ReturnType<RoomAdmissionController["remove"]>, reason: string) {
    if (!entry) return;
    const { pending, seat, spectator } = entry;
    if (seat !== undefined) this.release(seat, reason);
    if (pending) this.cancelPending(pending, reason);
    if (spectator !== undefined) this.transport.disconnect(spectator, reason);
    this.checkAllLeft();
  }

  private checkAllLeft() {
    if (this.state.phase === "draining" && countConnectedPlayers(this.state) === 0)
      this.onAllLeft?.();
  }

  disconnected(auth: PeerAuth, peer: PeerId) {
    if (this.pending.get(auth.playerId)?.peer === peer) {
      this.releasePendingUpgrade(auth);
      return;
    }
    const nowMs = this.options.now();
    this.lastKnownNowMs = nowMs;
    const player = auth.seat === undefined ? undefined : this.bound(auth.seat);
    if (player && (player.peer !== peer || player.connectionGen !== auth.connectionGen)) return;
    this.readyPeers.delete(peer);
    const result = applyRoomTransition(this.state, {
      type: "peer_disconnected",
      peer,
      graceMs: this.options.gracePeriodMs,
      nowMs,
    });
    if (!result.ok || result.state === this.state) return;
    this.state = result.state;
    if (player) {
      const seat = findPlayerSeat(this.state, player.playerId);
      if (seat?.status === "disconnected") {
        this.emit({ kind: "lost", player, graceUntilMs: seat.graceUntilMs });
        const group = this.members.get(player.playerId);
        if (group && !group.request.retainOnDisconnect) this.cancelGroup(group.request.requestId);
        else if (seat.graceUntilMs <= nowMs) this.sweep(nowMs);
      }
    }
    this.checkAllLeft();
  }

  sweep(now = this.options.now()) {
    this.lastKnownNowMs = now;
    if (this.state.phase === "closed" || this.state.phase === "settling") return;
    for (const group of this.groups.values())
      if (now >= group.expiresAtMs) this.cancelGroup(group.request.requestId);
    for (const seat of this.state.seats.values())
      if (
        seat.status === "disconnected" &&
        now >= seat.graceUntilMs &&
        findPlayerSeat(this.state, seat.playerId) === seat
      )
        this.revoke(seat.playerId, "grace expired");
    for (const claim of this.pending.values()) {
      if (now < claim.until) continue;
      this.releasePendingUpgrade(claim.auth);
      this.cancelPending(claim, "handshake timed out");
    }
  }

  bindTransportEvents(
    transport: ServerRoomTransport,
    host: HostSession | WorldHost,
    options: { onStart?: () => void; onDrainingAllLeft?: () => void },
  ) {
    this.host = host;
    this.transport = transport;
    this.onStart = options.onStart;
    this.onAllLeft = options.onDrainingAllLeft;
    // Rollback's hostGame owns seat zero and joins on transport connect.
    const connected = new Map<PeerId, PeerAuth>();
    const unsubscribe =
      this.options.initialState.firstSeat === 0
        ? transport.onEvent((event) => {
            if (event.type === "connect") {
              const auth = transport.resolvePeerAuth(event.peer);
              const publish =
                auth && this.attach(auth, event.peer) && this.promotePending(auth, event.peer);
              if (!publish || !auth) {
                if (auth) this.releasePendingUpgrade(auth);
                transport.disconnect(event.peer, "unauthorized");
                return;
              }
              connected.set(event.peer, auth);
              publish();
            } else if (event.type === "disconnect") {
              const auth = connected.get(event.peer);
              connected.delete(event.peer);
              if (auth) this.disconnected(auth, event.peer);
            }
          })
        : undefined;
    return () => {
      unsubscribe?.();
      this.listeners.clear();
    };
  }
}
