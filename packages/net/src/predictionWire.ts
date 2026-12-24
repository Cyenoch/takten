import { ByteReader, ByteWriter, MalformedMessage } from "./bytes";
import type { InputFrame, SelfFrame, EventIdentity, ActionIdentity } from "./prediction";
import { readTiming, writeTiming } from "./protocol";
import type { NetMessage, ReplicatedComponent } from "./replicationPlugin";
import { decodeFixed, encodeFixed, type FixedLayout, type Values } from "./schemaCodec";

export interface PacketHeader {
  readonly step: number;
  readonly sentAt: number;
  readonly echo: number;
  readonly echoAge: number;
  readonly rate: number;
  readonly packet: number;
  readonly newest: number;
  readonly before: number;
}

export type RoomControl =
  | { readonly op: "ping" | "pong"; readonly nonce: number }
  | { readonly op: "ready"; readonly versionCode: number }
  | { readonly op: "start"; readonly firstTick: number }
  | { readonly op: "retire"; readonly nextGen: number }
  | { readonly op: "resync"; readonly reason: number }
  | { readonly op: "baselineApplied"; readonly tick: number };

export const WorldMessage = {
  hello: 1,
  welcome: 2,
  state: 3,
  messages: 4,
  input: 5,
  snapshot: 6,
  control: 7,
} as const;
export const MAX_U32 = 0xffff_ffff;
export function requireWire(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new MalformedMessage(reason);
}
export function readPrefix(r: ByteReader): PacketHeader {
  return { ...readTiming(r), rate: r.u8(), packet: r.u32(), newest: r.u32(), before: r.u32() };
}
export function prefix(type: number, h: PacketHeader) {
  const w = new ByteWriter().u8(type);
  writeTiming(w, h);
  return w.u8(h.rate).u32(h.packet).u32(h.newest).u32(h.before);
}
const ops = ["ping", "pong", "ready", "start", "resync", "baselineApplied", "retire"] as const;
export function controlBytes(h: PacketHeader, gen: number, c: RoomControl) {
  const value =
    "nonce" in c
      ? c.nonce
      : c.op === "ready"
        ? c.versionCode
        : c.op === "start"
          ? c.firstTick
          : c.op === "resync"
            ? c.reason
            : c.op === "retire"
              ? c.nextGen
              : c.tick;
  return prefix(WorldMessage.control, h).u8(ops.indexOf(c.op)).u32(gen).u32(value).bytes();
}
export function readControl(r: ByteReader) {
  const op = ops[r.u8()],
    gen = r.u32(),
    value = r.u32();
  r.end();
  requireWire(op, "unknown control operation");
  return { op, gen, value };
}

export interface CommandRecord<C> {
  readonly frame: InputFrame<C>;
  readonly bytes: Uint8Array;
}
export function commandRecord<C>(
  layout: FixedLayout<C>,
  command: C,
  controlGen: number,
  inputSeq: number,
  tick: number,
): CommandRecord<C> {
  const viewTick = Math.floor(tick),
    viewFraction = Math.floor((tick - viewTick) * 256);
  if (!(tick >= 0 && viewTick <= MAX_U32))
    throw new RangeError("[net] invalid displayed tick " + tick);
  const payload = encodeFixed(layout, command);
  const frame = {
    controlGen,
    inputSeq,
    viewTick,
    viewFraction,
    command: decodeFixed(layout, payload),
  };
  return { frame, bytes: new ByteWriter().u32(viewTick).u8(viewFraction).raw(payload).bytes() };
}
export function inputBytes<C>(
  h: PacketHeader,
  records: readonly CommandRecord<C>[],
  suppressed: boolean,
) {
  const first = records[0]?.frame;
  if (!first || records.length > 6) throw new RangeError("[net] input count must be 1..6");
  const w = prefix(WorldMessage.input, h)
    .u32(first.controlGen)
    .u32(first.inputSeq)
    .u8(records.length)
    .u8(Number(suppressed));
  for (const record of records) w.raw(record.bytes);
  return w.bytes();
}
export function readInput<C>(r: ByteReader, layout: FixedLayout<C>) {
  const controlGen = r.u32(),
    first = r.u32(),
    count = r.u8(),
    flags = r.u8();
  requireWire(
    controlGen && first && count && count <= 6 && flags <= 1 && first + count - 1 <= MAX_U32,
    "invalid input batch",
  );
  const records: CommandRecord<C>[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = r.raw(5 + layout.byteLength);
    const data = new ByteReader(bytes);
    const frame = {
      controlGen,
      inputSeq: first + i,
      viewTick: data.u32(),
      viewFraction: data.u8(),
      command: decodeFixed(layout, data.raw(layout.byteLength)),
    };
    records.push({ frame, bytes });
  }
  r.end();
  return { controlGen, records, suppressed: !!flags };
}

export interface PublicSlot {
  readonly bytes: Uint8Array;
  readonly values: Values;
  readonly movingFor: number;
}
export type PublicRecord =
  | { readonly id: number; readonly gone: true }
  | {
      readonly id: number;
      readonly gone: false;
      readonly header?: { kind: number; version: number };
      readonly changed: number;
      readonly present: number;
      readonly jump: number;
      readonly slots: readonly (PublicSlot | undefined)[];
    };
export function readRecords(
  r: ByteReader,
  components: readonly ReplicatedComponent[],
  selfId: number,
) {
  const records: PublicRecord[] = [];
  const seen = new Set([selfId, 0]);
  for (let count = r.u8(); count > 0; count--) {
    const id = r.u32(),
      flag = r.u8();
    requireWire(!seen.has(id) && flag <= 2, "duplicate or invalid public actor " + id);
    seen.add(id);
    if (flag === 2) {
      records.push({ id, gone: true });
      continue;
    }
    if (flag) requireWire(r.u8() === 0, "public owner must be host");
    const header = flag ? { version: r.u8(), kind: r.u16() } : undefined;
    const changed = r.u16(),
      present = r.u16(),
      jump = r.u8();
    requireWire(
      (header || changed) &&
        !((changed | present) >>> components.length) &&
        (!header || !(present & ~changed)),
      "invalid public component masks",
    );
    const slots = components.map((component, i) => {
      if (!(changed & present & (1 << i))) return undefined;
      const bytes = r.raw(component.codec.byteLength);
      return {
        bytes,
        values: component.codec.decode(bytes),
        movingFor: component.interpolate.length ? r.u16() : 0,
      };
    });
    records.push({ id, gone: false, header, changed, present, jump, slots });
  }
  r.end();
  return records;
}
export type Part = "delta" | "only" | "first" | "middle" | "last";
export function snapshotBytes<S>(
  header: PacketHeader,
  layout: FixedLayout<S>,
  self: SelfFrame<S>,
  part: Part,
  records: readonly Uint8Array[],
) {
  const flags =
    (part === "only" ? 3 : part === "first" ? 1 : part === "last" ? 2 : 0) |
    (self.correction === "jump"
      ? 4
      : self.correction === "death"
        ? 8
        : self.correction === "observation"
          ? 16
          : 0);
  const w = prefix(WorldMessage.snapshot, header)
    .u32(self.controlGen)
    .u32(self.ackInputSeq)
    .u32(self.skippedMask)
    .u8(self.queuedTicks)
    .u8(flags)
    .u32(self.eventWatermark)
    .u32(self.actorId)
    .raw(encodeFixed(layout, self.state))
    .u8(records.length);
  for (const bytes of records) w.raw(bytes);
  return w.bytes();
}
export function readSnapshot<S>(
  r: ByteReader,
  h: PacketHeader,
  layout: FixedLayout<S>,
  components: readonly ReplicatedComponent[],
  assembling: boolean,
) {
  const controlGen = r.u32(),
    ackInputSeq = r.u32(),
    skippedMask = r.u32(),
    queuedTicks = r.u8(),
    flags = r.u8(),
    eventWatermark = r.u32(),
    actorId = r.u32();
  requireWire(
    controlGen &&
      actorId &&
      (flags < 16 || (flags & ~3) === 16) &&
      queuedTicks <= 8 &&
      (ackInputSeq >= 32 || skippedMask < 2 ** ackInputSeq),
    "invalid snapshot metadata",
  );
  const first = !!(flags & 1),
    last = !!(flags & 2);
  const part: Part = first
    ? last
      ? "only"
      : "first"
    : last
      ? "last"
      : assembling
        ? "middle"
        : "delta";
  const state = decodeFixed(layout, r.raw(layout.byteLength));
  const self: SelfFrame<S> = {
    tick: h.step,
    controlGen,
    ackInputSeq,
    skippedMask,
    queuedTicks,
    eventWatermark,
    actorId,
    state,
    correction:
      flags & 16
        ? "observation"
        : flags & 8
          ? "death"
          : part !== "delta"
            ? "baseline"
            : flags & 4
              ? "jump"
              : "normal",
  };
  return { self, part, first, last, records: readRecords(r, components, actorId) };
}

export interface Outcome {
  readonly message: NetMessage;
  readonly values: Values;
  readonly identity: EventIdentity;
}
export function writeOutcome(index: number, identity: EventIdentity, payload: Uint8Array) {
  return new ByteWriter()
    .u8(index)
    .u32(identity.eventSeq)
    .u32(identity.tick)
    .u32(identity.actorId)
    .u32(identity.controlGen)
    .u32(identity.inputSeq)
    .raw(payload)
    .bytes();
}
export function readOutcomes(r: ByteReader, messages: readonly NetMessage[]) {
  requireWire(r.remaining > 0 && r.remaining < 2048, "invalid outcome message length");
  const events: Outcome[] = [];
  while (r.remaining) {
    const message = messages[r.u8()];
    requireWire(message, "unknown outcome");
    const identity = {
      eventSeq: r.u32(),
      tick: r.u32(),
      actorId: r.u32(),
      controlGen: r.u32(),
      inputSeq: r.u32(),
    };
    requireWire(identity.eventSeq && validAction(identity), "invalid outcome identity");
    events.push({
      message,
      identity,
      values: message.codec.decode(r.raw(message.codec.byteLength)),
    });
  }
  return events;
}
export function validAction({ actorId, controlGen, inputSeq }: ActionIdentity) {
  return (
    [actorId, controlGen, inputSeq].every((n) => Number.isInteger(n) && n >= 0 && n <= MAX_U32) &&
    !!controlGen === !!inputSeq &&
    (!inputSeq || !!actorId)
  );
}
