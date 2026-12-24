import type { App, Plugin } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { hashString, type Vec3 } from "@takten/math";
import { checkedInteger } from "./plugin";
import { compileReplication, type NetMessage, type ReplicatedComponent } from "./replicationPlugin";
import type { WorldClient, WorldHost } from "./replication";
import { encodeFixed, type FixedLayout, type Values } from "./schemaCodec";
import { PredictionHost } from "./predictionHost";
import { PredictionClient } from "./predictionClient";
import { authorityInputs, type AuthorityInputs } from "./authorityInput";
import type { HitDecision } from "./hitTime";
import { PROTOCOL } from "./protocol";

export interface InputFrame<C> {
  readonly controlGen: number;
  readonly inputSeq: number;
  readonly viewTick: number;
  readonly viewFraction: number;
  readonly command: C;
}

export interface SelfFrame<S> {
  readonly tick: number;
  readonly controlGen: number;
  readonly actorId: number;
  readonly ackInputSeq: number;
  readonly skippedMask: number;
  readonly queuedTicks: number;
  readonly eventWatermark: number;
  readonly correction: "normal" | "jump" | "baseline" | "death" | "observation";
  readonly state: S;
}

export type SeatInput<C> =
  | { readonly kind: "command"; readonly frame: InputFrame<C> }
  | { readonly kind: "substitute"; readonly inputSeq: number; readonly held: C }
  | { readonly kind: "inactive" };

export interface HostProjection<C, S> {
  consume(seat: number, tick: number, input: SeatInput<C>): void;
  readSelf(seat: number): {
    readonly actorId: number;
    readonly state: S;
    readonly correction?: "jump" | "death";
  };
  /** Capture once at terminal retirement. Reconnecting owners get this row alone. */
  result?(seat: number): { readonly actorId: number; readonly state: S };
  /** Explicit allow-list for a suspended seat. Supply only fields authorized for this viewer. */
  readonly observation?: {
    readSelf(seat: number): { readonly actorId: number; readonly state: S };
    priority(id: EntityId, seat: number, known: boolean): "hidden" | "urgent" | "near" | "far";
  };
  /** Notification after validating the committed player and loaded version. */
  ready?(seat: number): void;
  selectHistory?(seat: number, tick: number, input: SeatInput<C>): HitDecision | undefined;
  /** Optional placement gate. A waiting peer can still exchange controls. */
  placed?(seat: number): boolean;
  invalidated?(seat: number, controlGen: number, first: number, last: number): void;
  priority(id: EntityId, seat: number, known: boolean): "hidden" | "urgent" | "near" | "far";
}

export interface PredictionModel<C, S, Cue> {
  /** Spatial distance of a correction when the model has a position. */
  distance?(from: S, to: S): number;
  advance(state: S, frame: InputFrame<C>, dt: number, emit: (cue: Cue) => void): S;
}

export type MotionField = readonly [component: ReplicatedComponent, field: string];
export type MotionVector = readonly [x: MotionField, y: MotionField, z: MotionField];
export type MotionBits = readonly [...MotionField, mask: number];

export interface RemoteMotion3D {
  readonly center: MotionVector;
  readonly velocity: MotionVector;
  readonly yaw: MotionField;
  readonly phase: MotionBits;
  readonly grounded: MotionBits;
}

export interface PredictionSpec<C, S, Cue> {
  readonly version: string;
  /** Resolved simulation resources, in registration order. */
  readonly simulation?: readonly string[];
  readonly stepRate: number;
  readonly snapshotRate: number;
  readonly command: FixedLayout<C>;
  readonly self: FixedLayout<S>;
  readonly components: readonly ReplicatedComponent[];
  readonly remoteMotion?: RemoteMotion3D;
  readonly events: readonly NetMessage[];
  readonly model: (app: App) => PredictionModel<C, S, Cue>;
}

export interface MotionSample3D {
  readonly center: Readonly<Vec3>;
  readonly velocity: Readonly<Vec3>;
  readonly phase: "placement" | "supported" | "rising" | "falling";
  readonly grounded: boolean;
  readonly yaw: number;
  readonly tick: number;
  readonly actorId: number;
  readonly jump: number;
}

export interface PredictionStats {
  readonly rttMs: number | undefined;
  readonly jitterMs: number;
  readonly stateAgeMs: number;
  readonly inputDepth: number;
  readonly lateFraction: number;
  readonly replayedSteps: number;
  readonly correctionMetres: number;
  readonly bufferedBytes: number | undefined;
}

export interface ClientPrediction<C, S, Cue> {
  submit(command: C, displayedTick: number, suppressed?: boolean): InputFrame<C>;
  state(): S | undefined;
  checkpoint(): SelfFrame<S> | undefined;
  readonly firstTick: number | undefined;
  resync(reason: number): void;
  sampleRemote(id: number, displayedTick: number): MotionSample3D | undefined;
  onCue(consume: (cue: Cue, frame: InputFrame<C>) => void): () => void;
  stats(): PredictionStats;
}

export interface PredictedWorld<C, S, Cue> {
  readonly plugin: Plugin;
  readonly profile: PredictionProfile;
  readonly authority: AuthorityInputs<C>;
  readonly fingerprint: string;
  bindHost(host: WorldHost, projection: HostProjection<C, S>): () => void;
  bindClient(client: WorldClient): ClientPrediction<C, S, Cue>;
}

export interface EventIdentity {
  readonly eventSeq: number;
  readonly tick: number;
  readonly actorId: number;
  readonly controlGen: number;
  readonly inputSeq: number;
}

export type ActionIdentity = Pick<EventIdentity, "actorId" | "controlGen" | "inputSeq">;
export interface PredictionProfile {
  readonly fingerprint: string;
  readonly versionCode: number;
  readonly stepRate: number;
  readonly snapshotRate: number;
  readonly commandBytes: number;
  readonly selfBytes: number;
  readonly componentBytes: readonly number[];
  readonly eventBytes: readonly number[];
  readonly maxInputBytes: number;
  readonly snapshotBytes: number;
  readonly maxRecordBytes: number;
}

const phases = ["placement", "supported", "rising", "falling"] as const;
export type MotionReader = (
  slots: readonly (Values | undefined)[],
  actorId: number,
  jump: number,
  tick: number,
) => MotionSample3D | undefined;

function compileMotion(components: readonly ReplicatedComponent[], motion: RemoteMotion3D) {
  const mapping: number[][] = [];
  const used = new Map<string, number>();
  function resolve(path: string, [component, name, mask]: MotionField | MotionBits, width = 0) {
    const slot = components.indexOf(component);
    const index = component.projection?.fields.findIndex((f) => f.name === name) ?? -1;
    const field = component.projection?.fields[index];
    const fail = () =>
      new Error(
        "[net] remoteMotion." +
          path +
          " needs a distinct public " +
          (width ? width + "-bit unsigned mask" : "numeric scalar") +
          ", got " +
          component.def.name +
          "." +
          name +
          "/" +
          mask,
      );
    if (
      slot < 0 ||
      !field ||
      field.def.isFixedArray ||
      field.def.kind === "bool" ||
      field.def.symbols
    )
      throw fail();
    const bits = mask ?? 0xffffffff;
    const key = slot + "/" + index;
    const other = used.get(key) ?? 0;
    if (other & bits) throw fail();
    used.set(key, other | bits);
    const shift = 31 - Math.clz32(bits & -bits);
    if (
      width &&
      (!field.def.kind.startsWith("u") ||
        field.rules.scale !== undefined ||
        !Number.isInteger(bits) ||
        bits <= 0 ||
        bits >= 2 ** (field.def.byteSize * 8) ||
        bits >>> shift !== (1 << width) - 1 ||
        (field.rules.flags && bits >= 2 ** field.rules.flags.length))
    )
      throw fail();
    mapping.push([slot, index, mask ?? 0]);
    return (values: readonly (Values | undefined)[]) => {
      const n = values[slot]![name] as number;
      return width ? (n & bits) >>> shift : n;
    };
  }
  function vector(name: "center" | "velocity") {
    if (motion[name]?.length !== 3)
      throw new Error("[net] remoteMotion." + name + " requires three public fields");
    const [x, y, z] = motion[name].map((field, i) => resolve(name + "[" + i + "]", field));
    return (slots: readonly (Values | undefined)[]) => ({
      x: x!(slots),
      y: y!(slots),
      z: z!(slots),
    });
  }
  const center = vector("center"),
    velocity = vector("velocity");
  const yaw = resolve("yaw", motion.yaw),
    phase = resolve("phase", motion.phase, 2),
    grounded = resolve("grounded", motion.grounded, 1);
  const read: MotionReader = (slots, actorId, jump, tick) => {
    if (mapping.some(([slot]) => !slots[slot!])) return undefined;
    return {
      actorId,
      jump,
      tick,
      center: center(slots),
      velocity: velocity(slots),
      yaw: yaw(slots),
      phase: phases[phase(slots)]!,
      grounded: grounded(slots) === 1,
    };
  };
  return { read, signature: [mapping, phases] };
}

function checkNames(path: string, names: readonly string[], limit: number) {
  checkedInteger(path + ".length", names.length, 0, limit);
  const seen = new Set<string>();
  names.forEach((name, i) => {
    if (!name || seen.has(name))
      throw new Error("[net] " + path + "[" + i + "] needs a unique name, got " + name);
    seen.add(name);
  });
}

/** Compile the wire plan once. Only a live binding owns a model or delivery state. */
export function definePredictedWorld<C, S, Cue>(
  spec: PredictionSpec<C, S, Cue>,
): PredictedWorld<C, S, Cue> {
  const { version, command, self, model } = spec;
  if ("claims" in spec || "isVisible" in spec)
    throw new Error("[net] predicted worlds use priority only and cannot register claims");
  checkedInteger("version.length", version.length, 1, 255);
  const stepRate = checkedInteger("stepRate", spec.stepRate, 1, 60);
  const snapshotRate = checkedInteger("snapshotRate", spec.snapshotRate, 1, stepRate);
  const components = Object.freeze([...spec.components]);
  const events = Object.freeze([...spec.events]);
  checkNames(
    "components",
    components.map((c) => c.def.name),
    14,
  );
  checkNames(
    "events",
    events.map((e) => e.name),
    255,
  );
  for (const c of components) {
    if (!c.projection || c.isValid || c.optional)
      throw new Error(
        "[net] " +
          c.def.name +
          " needs explicitly selected public fields without ownership options",
      );
  }
  const motion = spec.remoteMotion && compileMotion(components, spec.remoteMotion);
  const maxInputBytes = checkedInteger(
    "command.batchBytes",
    38 + 6 * (5 + command.byteLength),
    68,
    2048,
  );
  const snapshotBytes = 51 + self.byteLength;
  const componentBytes = Object.freeze(components.map((c) => c.codec.byteLength));
  const maxRecordBytes = components.reduce(
    (sum, c) => sum + c.codec.byteLength + (c.interpolate.length ? 2 : 0),
    14,
  );
  checkedInteger(
    "self + components single snapshot bytes",
    snapshotBytes + maxRecordBytes,
    0,
    2048,
  );
  const eventBytes = Object.freeze(
    events.map((e, i) => {
      if (!e.reliable) throw new Error("[net] events[" + i + "] " + e.name + " must be reliable");
      return checkedInteger(
        "events[" + i + "] " + e.name + " entry bytes",
        21 + e.codec.byteLength,
        21,
        2047,
      );
    }),
  );
  encodeFixed(command, command.substitute());
  const parts = [
    "prediction",
    PROTOCOL,
    2,
    version,
    spec.simulation ?? [],
    stepRate,
    snapshotRate,
    command.signature,
    self.signature,
    components.map((c) => [c.codec.signature, c.interpolate]),
    motion?.signature ?? null,
    events.map((e) => [e.name, e.codec.signature, "host", e.reliable, e.disposition]),
  ];
  const versionCode = hashString(
    parts
      .map((part) => {
        const text = JSON.stringify(part);
        return text.length + ":" + text;
      })
      .join(""),
  );
  const fingerprint = "world/predicted/" + versionCode;
  const profile = Object.freeze({
    fingerprint,
    versionCode,
    stepRate,
    snapshotRate,
    commandBytes: command.byteLength,
    selfBytes: self.byteLength,
    componentBytes,
    eventBytes,
    maxInputBytes,
    snapshotBytes,
    maxRecordBytes,
  });
  const plugin = Object.freeze(
    compileReplication({ version, components, messages: events }, profile),
  );
  const evidence = authorityInputs(fingerprint, command);
  return Object.freeze({
    plugin,
    profile,
    fingerprint,
    authority: evidence.authority,
    bindHost(host: WorldHost, projection: HostProjection<C, S>) {
      host.bindPrediction(
        "host",
        profile,
        (context) => new PredictionHost(context, command, self, projection, evidence),
      );
      return () => host.close("prediction unbound");
    },
    bindClient(client: WorldClient) {
      return client.bindPrediction(
        "client",
        profile,
        (context) => new PredictionClient(context, command, self, model(context.app), motion?.read),
      );
    },
  });
}
