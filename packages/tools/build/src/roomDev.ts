import { randomBytes, randomUUID } from "node:crypto";
import type { SceneSelection } from "@takten/scene/runtime";
import {
  timingSafeTokenEqual,
  refuseNonLoopbackHost,
  refuseLoopbackOrigin,
  hasValidLoopbackBearerToken,
  resolveContainedServerEntry,
  type Project,
} from "@takten/tools-host";
import { Result, Schema } from "effect";

import type { WsUpstreamBridge } from "./wsProxy";

export const PeerLabelSchema = Schema.Literals(["A", "B"]);
export type PeerLabel = (typeof PeerLabelSchema)["Type"];

const PEER_LABELS: readonly PeerLabel[] = ["A", "B"];

export const PeerConnectingStatusSchema = Schema.Struct({
  phase: Schema.Literals(["connecting", "authenticated", "admitting"]),
});

export const PeerActiveStatusSchema = Schema.Struct({
  phase: Schema.Literals(["loading", "ready", "playing", "reconnecting"]),
  seat: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  roomId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  protocol: Schema.Literal("takten.v1"),
});

export const PeerTerminalStatusSchema = Schema.Struct({
  phase: Schema.Literals(["ended", "failed"]),
  reason: Schema.NonEmptyString.check(Schema.isMaxLength(240)),
});

export const PeerStatusSchema = Schema.Union([
  PeerConnectingStatusSchema,
  PeerActiveStatusSchema,
  PeerTerminalStatusSchema,
]);
export type PeerStatus = (typeof PeerStatusSchema)["Type"];

export const RoomDevStatusSchema = Schema.Struct({
  run: Schema.NonEmptyString,
  source: Schema.Literals(["disk", "session"]),
  revision: Schema.NonEmptyString,
  generation: Schema.NonEmptyString,
  peers: Schema.Struct({
    A: PeerStatusSchema,
    B: PeerStatusSchema,
  }),
});
export type RoomDevStatus = (typeof RoomDevStatusSchema)["Type"];

export const RoomDevPeerReportSchema = Schema.Struct({
  generation: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  peer: PeerLabelSchema,
  phase: Schema.Literals([
    "authenticated",
    "admitting",
    "loading",
    "ready",
    "playing",
    "reconnecting",
    "ended",
    "failed",
  ]),
  seat: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  roomId: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(256))),
  roomIncarnation: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(256))),
  protocol: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(64))),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  baselineInstalled: Schema.optionalKey(Schema.Boolean),
  startMapped: Schema.optionalKey(Schema.Boolean),
  subjectId: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(256))),
  connectionId: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(128))),
});
export type RoomDevPeerReport = (typeof RoomDevPeerReportSchema)["Type"];

export const RoomDevReconnectRequestSchema = Schema.Struct({
  generation: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  peer: PeerLabelSchema,
});

export type RoomDevRole = "controller" | "observer";
export type RoomDevAction =
  "read" | "takeover" | "write_input" | "disconnect" | "close" | "write_result";

export const RoomDevActionRequestSchema = Schema.Struct({
  generation: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  action: Schema.Literals([
    "read",
    "takeover",
    "write_input",
    "disconnect",
    "close",
    "write_result",
  ]),
  peer: Schema.optionalKey(PeerLabelSchema),
});

export interface RoomDevActionAuthorization {
  readonly allowed: boolean;
  readonly reason?: string;
}

const OBSERVER_DENIAL_REASONS: Readonly<Record<Exclude<RoomDevAction, "read">, string>> = {
  takeover: "Read-only observer cannot take over a live or synchronized room",
  write_input: "Read-only observer cannot change live or recorded player input",
  disconnect: "Read-only observer cannot disconnect a participant",
  close: "Read-only observer cannot close a paired room run",
  write_result: "Read-only observer cannot write or modify historical room results",
};

/** Enforces read-only observation authority across live and synchronized room actions. */
export function authorizeRoomDevAction(
  role: RoomDevRole,
  action: RoomDevAction,
): RoomDevActionAuthorization {
  if (action === "read") return { allowed: true };
  if (role === "observer") {
    return { allowed: false, reason: OBSERVER_DENIAL_REASONS[action] };
  }
  if (action === "takeover" || action === "write_result" || action === "write_input") {
    return {
      allowed: false,
      reason: `Paired room dev does not permit ${action} over the live authoritative room`,
    };
  }
  return { allowed: true };
}

export const ROOM_DEV_ROUTE_BASE = "/_engine/room-dev";
export const ROOM_DEV_CONTROLLER_HEADER = "x-takten-room-controller";
export const ROOM_DEV_OBSERVER_HEADER = "x-takten-room-observer";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
/** Checks whether a CLI/listen hostname resolves strictly to local loopback. */
export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.trim().toLowerCase());
}

export interface ValidateRoomDevLaunchOptions {
  readonly project: Project;
  readonly roomPeers: unknown;
  readonly hostname: string;
  readonly noServer: boolean;
  readonly scene?: SceneSelection | undefined;
}

/**
 * Validates all paired room playtest prerequisites BEFORE acquiring any ports, Docker services,
 * child processes, or peer views. Throws an explicit error naming the offending argument or field.
 */
export function validateRoomDevLaunch(options: ValidateRoomDevLaunchOptions): void {
  const { project, roomPeers, hostname, noServer, scene } = options;
  if (roomPeers !== 2) {
    throw new Error(
      `[dev] --room-peers currently supports only 2 local peers, got ${String(roomPeers)}`,
    );
  }
  if (!isLoopbackHostname(hostname)) {
    throw new Error(
      `[dev] --room-peers 2 requires a loopback --host (localhost, 127.0.0.1, or ::1), got "${hostname}"`,
    );
  }
  if (noServer) {
    throw new Error(
      "[dev] --room-peers 2 cannot be combined with --no-server: a real bundled backend is required",
    );
  }
  if (scene !== undefined) {
    throw new Error(
      "[dev] --room-peers 2 cannot be combined with --scene: paired room playtest preserves the project's ordinary launch intent",
    );
  }
  const serverCfg = project.config.server;
  if (!serverCfg) {
    throw new Error(
      '[dev] --room-peers 2 requires a configured bundled room server in takten.json ("server.entry")',
    );
  }
  // Validates existence and project-root containment (including symlink checks) before side effects.
  resolveContainedServerEntry(project, "entry", serverCfg.entry);
}

export interface RoomDevMeta {
  readonly run: string;
  readonly source: "disk" | "session";
  readonly revision: string;
}

export type RoomDevReportResult =
  | { readonly ok: true; readonly status: RoomDevStatus }
  | {
      readonly ok: false;
      readonly code: "stale_generation" | "invalid_transition" | "mismatch" | "disposed";
      readonly reason: string;
      readonly status?: RoomDevStatus;
    };

export interface RoomDevDisconnectResult {
  readonly ok: boolean;
  readonly closed: boolean;
  readonly generation: string;
  readonly reason?: string;
}

/** Drop the whole diagnostic when it may contain quoted or multi-part credentials. */
export function sanitizeRoomDevReason(raw: string): string {
  if (
    /\b(?:bearer\s+|ticket\.|eyJ[\w-]+\.|[0-9a-f]{64}\b)|(?:token|ticket|secret|api[_-]?key|authorization|cookie|sec-websocket-protocol|password)["']?\s*[:=]/i.test(
      raw,
    )
  )
    return "Sensitive diagnostic withheld";
  return (
    raw
      .replaceAll(/[\p{Cc}\p{Cf}]/gu, " ")
      .trim()
      .slice(0, 240) || "unknown error"
  );
}

export const RoomAdmissionSchema = Schema.Struct({
  subjectId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  roomId: Schema.NonEmptyString.check(Schema.isMaxLength(256), Schema.isPattern(/^[\w.:-]+$/)),
  roomIncarnation: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  seat: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
type Admission = typeof RoomAdmissionSchema.Type;
type Connection = {
  readonly bridge: WsUpstreamBridge;
  readonly admission: Admission;
  phase: "admitted" | "loading" | "ready" | "playing";
};
interface Peer {
  status: PeerStatus;
  identity?: Admission;
  connection?: Connection;
  lastId?: string;
}
const freshPeers = (): Record<PeerLabel, Peer> => ({
  A: { status: { phase: "connecting" } },
  B: { status: { phase: "connecting" } },
});
export type RoomLifecycle = "restarting" | "ready" | "failed" | "ended";
const credential = () => randomBytes(32).toString("hex");

export class RoomDevController {
  private readonly viewKey = credential();
  private readonly cookieName = "takten-view-" + randomUUID();
  private currentGeneration: string = randomUUID();
  private phase: RoomLifecycle = "restarting";
  private peers = freshPeers();
  private admissions = new AbortController();
  private readonly meta: RoomDevMeta;
  private readonly listeners = new Set<(phase: RoomLifecycle, status: RoomDevStatus) => void>();
  private publicOrigin?: string;
  private launchCode = credential();
  private ownerSession = "";
  private currentControllerToken = credential();
  readonly observerToken = credential();

  constructor(meta: Partial<RoomDevMeta> = {}) {
    this.meta = {
      run: meta.run ?? "room-dev-" + this.generation,
      source: meta.source ?? "disk",
      revision: meta.revision ?? "live",
    };
  }

  get generation() {
    return this.currentGeneration;
  }

  get origin() {
    return this.publicOrigin;
  }

  get lifecycle() {
    return this.phase;
  }

  get signal() {
    return this.admissions.signal;
  }

  get isDisposed() {
    return this.phase === "ended";
  }

  get controllerToken() {
    return this.currentControllerToken;
  }

  get launchUrl() {
    return this.origin + "/#" + this.launchCode;
  }

  setPublicOrigin(origin: string) {
    this.publicOrigin = origin;
  }

  isAdmissionReady() {
    return this.phase === "ready" && this.origin !== undefined;
  }

  subscribe(listener: (phase: RoomLifecycle, status: RoomDevStatus) => void) {
    this.listeners.add(listener);
    listener(this.phase, this.status());
    return () => this.listeners.delete(listener);
  }

  private publish() {
    for (const listener of this.listeners) listener(this.phase, this.status());
  }

  /** Only the original launch can acquire a session. A session can renew across backend replacements. */
  authorizePage(request: Request) {
    if (
      this.isDisposed ||
      !this.origin ||
      request.headers.has(ROOM_DEV_OBSERVER_HEADER) ||
      refuseNonLoopbackHost(request, this.origin) ||
      refuseLoopbackOrigin(request, this.origin)
    )
      return;
    if (hasValidLoopbackBearerToken(request, this.launchCode)) {
      this.launchCode = "";
      this.ownerSession = credential();
    } else if (!hasValidLoopbackBearerToken(request, this.ownerSession)) return;
    return {
      session: this.ownerSession,
      controller: this.controllerToken,
      status: this.status(),
      lifecycle: this.phase,
    };
  }

  authenticateRequest(request: Request): RoomDevRole | null {
    if (this.isDisposed || !this.origin || refuseNonLoopbackHost(request, this.origin)) return null;
    if (
      timingSafeTokenEqual(request.headers.get(ROOM_DEV_OBSERVER_HEADER) ?? "", this.observerToken)
    )
      return "observer";
    if (!this.ownerSession || refuseLoopbackOrigin(request, this.origin)) return null;
    return hasValidLoopbackBearerToken(request, this.ownerSession) &&
      timingSafeTokenEqual(
        request.headers.get(ROOM_DEV_CONTROLLER_HEADER) ?? "",
        this.controllerToken,
      )
      ? "controller"
      : null;
  }

  ownsViews(request: Request): boolean {
    if (!this.origin || refuseNonLoopbackHost(request, this.origin)) return false;
    const cookie = request.headers
      .get("cookie")
      ?.split(/;\s*/)
      .find((value) => value.startsWith(this.cookieName + "="));
    return timingSafeTokenEqual(cookie?.split("=")[1] ?? "", this.viewKey);
  }

  get viewCookie() {
    return (
      this.cookieName +
      "=" +
      this.viewKey +
      "; HttpOnly; SameSite=Strict; Path=" +
      ROOM_DEV_ROUTE_BASE
    );
  }

  beginGeneration(nextGeneration: string = randomUUID()) {
    if (this.isDisposed) return this.generation;
    this.phase = "restarting";
    this.currentGeneration = nextGeneration;
    this.currentControllerToken = credential();
    this.release();
    this.admissions = new AbortController();
    this.publish();
    return nextGeneration;
  }

  activateGeneration(generation: string) {
    if (this.phase !== "restarting" || generation !== this.generation || !this.origin) return false;
    this.phase = "ready";
    this.publish();
    return true;
  }

  failGeneration(generation: string, reason: string) {
    if (this.isDisposed || this.phase === "failed" || generation !== this.generation) return;
    this.phase = "failed";
    this.release({ phase: "failed", reason: sanitizeRoomDevReason(reason) });
    this.publish();
  }

  private release(status?: PeerStatus) {
    const previous = this.peers;
    this.peers = freshPeers();
    this.admissions.abort();
    for (const label of PEER_LABELS) {
      if (status) this.peers[label].status = status;
      previous[label].connection?.bridge.closeFromDisconnect("room generation ended");
    }
  }

  dispose() {
    if (this.isDisposed) return;
    this.phase = "ended";
    this.release({ phase: "ended", reason: "dev server closed" });
    this.publish();
    this.listeners.clear();
  }

  activeBridgeCount(label?: PeerLabel): number {
    return label === undefined
      ? PEER_LABELS.filter((peer) => this.peers[peer].connection).length
      : Number(!!this.peers[label].connection);
  }

  registerPeerBridge(
    generation: string,
    label: PeerLabel,
    bridge: WsUpstreamBridge,
    id: string,
    admission: Admission,
  ): boolean {
    if (!this.isAdmissionReady() || generation !== this.generation) {
      bridge.closeFromDisconnect("room generation ended");
      return false;
    }
    const peer = this.peers[label];
    if (peer.connection || peer.lastId === id) {
      this.failGeneration(generation, "Peer " + label + ": conflicting room connections");
      bridge.closeFromDisconnect("conflicting room connections");
      return false;
    }
    const other = this.peers[label === "A" ? "B" : "A"].identity;
    const own = peer.identity;
    if (
      (own &&
        (own.subjectId !== admission.subjectId ||
          own.seat !== admission.seat ||
          own.roomId !== admission.roomId ||
          own.roomIncarnation !== admission.roomIncarnation)) ||
      (other &&
        (other.subjectId === admission.subjectId ||
          other.seat === admission.seat ||
          other.roomId !== admission.roomId ||
          other.roomIncarnation !== admission.roomIncarnation))
    ) {
      this.failGeneration(generation, "Peer " + label + ": authenticated room or seat mismatch");
      bridge.closeFromDisconnect("authenticated room or seat mismatch");
      return false;
    }
    peer.identity = admission;
    peer.lastId = id;
    peer.connection = { bridge, admission, phase: "admitted" };
    if (peer.status.phase !== "reconnecting") peer.status = { phase: "admitting" };
    this.publish();
    return true;
  }

  unregisterPeerBridge(label: PeerLabel, bridge: WsUpstreamBridge) {
    const peer = this.peers[label];
    if (peer.connection?.bridge !== bridge) return;
    delete peer.connection;
    if ("seat" in peer.status) peer.status = { ...peer.status, phase: "reconnecting" };
    else peer.status = { phase: "connecting" };
    this.publish();
  }

  disconnectPeer(generation: string, label: PeerLabel): RoomDevDisconnectResult {
    const current = this.generation;
    if (!this.isAdmissionReady() || generation !== current)
      return { ok: false, closed: false, generation: current, reason: "stale generation" };
    const conn = this.peers[label].connection;
    if (!conn?.bridge.isOpen)
      return { ok: false, closed: false, generation: current, reason: "no open room connection" };
    conn.bridge.closeFromDisconnect("local reconnect test");
    return { ok: true, closed: true, generation };
  }

  reportPeerStatus(report: RoomDevPeerReport): RoomDevReportResult {
    if (this.isDisposed) return { ok: false, code: "disposed", reason: "run ended" };
    if (report.generation !== this.generation)
      return { ok: false, code: "stale_generation", reason: "stale generation" };
    const invalid = (reason: string): RoomDevReportResult => ({
      ok: false,
      code: "invalid_transition",
      reason,
      status: this.status(),
    });
    if (!this.isAdmissionReady()) return invalid("generation inactive");
    const peer = this.peers[report.peer];
    const conn = peer.connection;
    const fail = (reason: string): RoomDevReportResult => {
      this.failGeneration(report.generation, "Peer " + report.peer + ": " + reason);
      return { ok: false, code: "mismatch", reason, status: this.status() };
    };
    if (!peer.lastId && (report.phase === "authenticated" || report.phase === "admitting")) {
      if (peer.status.phase !== "connecting" && peer.status.phase !== "authenticated")
        return invalid("admission already in progress");
      peer.status = { phase: report.phase };
      this.publish();
      return { ok: true, status: this.status() };
    }
    // Recovery requests run after the old socket has closed. A failure belongs to the
    // recovery attempt only while no replacement has been admitted.
    if (
      report.phase === "failed" &&
      !conn &&
      report.connectionId === undefined &&
      peer.status.phase === "reconnecting"
    )
      return fail("room recovery failed");
    if (report.connectionId !== peer.lastId) return invalid("stale connection");
    if (peer.lastId && !conn) return invalid("connection closed");
    if (report.phase === "reconnecting") return invalid("the proxy still has an open connection");
    if (report.phase === "failed" || report.phase === "ended") {
      const reason = report.reason;
      return fail(
        reason && /^(?:login|match|resume) failed \([0-9]{1,3}\)$/.test(reason)
          ? reason
          : "Game startup or admission ended",
      );
    }
    if (!conn?.bridge.isOpen) return invalid("missing active room connection");
    const { seat, roomId, roomIncarnation, subjectId } = conn.admission;
    if (
      report.seat !== seat ||
      (report.roomId !== undefined && report.roomId !== roomId) ||
      (report.subjectId !== undefined && report.subjectId !== subjectId) ||
      (report.roomIncarnation !== undefined && report.roomIncarnation !== roomIncarnation) ||
      report.protocol !== "takten.v1"
    )
      return fail("session evidence mismatch");
    switch (report.phase) {
      case "loading":
        if (conn.phase !== "admitted") return invalid("unexpected seat assignment");
        break;
      case "ready":
        if (conn.phase !== "loading" || !report.baselineInstalled)
          return invalid("missing baseline");
        break;
      case "playing":
        if (conn.phase !== "ready" || !report.startMapped || !report.baselineInstalled)
          return invalid("missing baseline or start");
        break;
      default:
        return invalid("unexpected phase");
    }
    conn.phase = report.phase;
    peer.status = { phase: report.phase, seat, roomId, protocol: "takten.v1" };
    this.publish();
    return { ok: true, status: this.status() };
  }

  status(): RoomDevStatus {
    return {
      ...this.meta,
      generation: this.generation,
      peers: { A: { ...this.peers.A.status }, B: { ...this.peers.B.status } },
    };
  }
}
export function decodeRoomDevPeerReport(body: unknown): Result.Result<RoomDevPeerReport, string> {
  const result = Schema.decodeUnknownResult(RoomDevPeerReportSchema)(body, {
    onExcessProperty: "error",
  });
  return Result.isFailure(result)
    ? Result.fail("invalid peer report")
    : Result.succeed(result.success);
}
