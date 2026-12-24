import type { Plugin } from "@takten/core";
import type { RawResourceDef, World } from "@takten/ecs";
import { defineRecordedCommand, type Recording } from "@takten/replay";
import { ByteReader, ByteWriter } from "./bytes";
import type { HitDecision } from "./hitTime";
import type { SeatInput } from "./prediction";
import { decodeFixed, encodeFixed, type FixedLayout } from "./schemaCodec";

export interface ResolvedInput<C> {
  readonly controlGen: number;
  readonly input: SeatInput<C>;
  readonly history?: HitDecision;
}
export interface AuthorityInputs<C> {
  readonly resource: RawResourceDef;
  readonly plugin: Plugin;
  read(world: World, seat: number): ResolvedInput<C>;
  /** Validate complete evidence before constructing an offline ReplayPlayer. */
  verify(recording: Recording): void;
}
const reasons = ["requested", "clipped", "estimated", "latest", "server"] as const;

/** The same Arena rows drive live systems and offline replay. RecordedCommand clears them after capture. */
export function authorityInputs<C>(fingerprint: string, layout: FixedLayout<C>) {
  // Per row: kind, generation, sequence, displayed time, chosen time/reason, command.
  const stride = 20 + layout.byteLength;
  const { resource, plugin, bytes } = defineRecordedCommand("Authority/" + fingerprint, {
    byteLength: 4 + 63 * stride,
  });
  function readRow(data: Uint8Array, seat: number): ResolvedInput<C> {
    if (!Number.isInteger(seat) || seat < 1 || seat > 63)
      throw new RangeError("[net] authority seat must be in 1..63");
    const r = new ByteReader(data.subarray(4 + (seat - 1) * stride, 4 + seat * stride));
    const kind = r.u8(),
      controlGen = r.u32();
    if (!kind) return { controlGen, input: { kind: "inactive" } };
    const inputSeq = r.u32(),
      viewTick = r.u32(),
      viewFraction = r.u8();
    const tick = r.u32(),
      fraction = r.u8(),
      reason = r.u8();
    if (!controlGen || !inputSeq || kind > 2 || reason > reasons.length)
      throw new Error("[net] invalid authority evidence at seat " + seat);
    const history = reason ? { tick, fraction, reason: reasons[reason - 1]! } : undefined;
    const command = decodeFixed(layout, r.raw(layout.byteLength));
    return {
      controlGen,
      history,
      input:
        kind === 1
          ? { kind: "command", frame: { inputSeq, controlGen, viewTick, viewFraction, command } }
          : { kind: "substitute", inputSeq, held: command },
    };
  }
  const authority: AuthorityInputs<C> = {
    resource,
    plugin,
    read(world, seat) {
      return readRow(bytes(world), seat);
    },
    verify(recording) {
      const index = recording.inputs.findIndex(
        (r) => r.name === resource.name && r.byteLength === resource.byteLength,
      );
      if (index < 0)
        throw new Error("[net] missing authority input or incompatible fingerprint " + fingerprint);
      const offset = recording.inputs.slice(0, index).reduce((n, r) => n + r.byteLength, 0);
      const length = recording.inputs.reduce((n, r) => n + r.byteLength, 0);
      for (let i = 0; i < recording.steps.length; i++) {
        const input = recording.steps[i]?.input;
        const tick = recording.firstStep + i + 1;
        if (input?.length !== length || new ByteReader(input.subarray(offset)).u32() !== tick)
          throw new Error("[net] missing authority boundary at tick " + tick);
        const data = input.subarray(offset);
        for (let seat = 1; seat <= 63; seat++) readRow(data, seat);
      }
    },
  };
  return {
    authority,
    start(world: World, tick: number) {
      const target = bytes(world);
      new DataView(target.buffer, target.byteOffset, 4).setUint32(0, tick, true);
    },
    write(world: World, seat: number, gen: number, input: SeatInput<C>, history?: HitDecision) {
      const frame = input.kind === "command" ? input.frame : undefined;
      const w = new ByteWriter().u8(frame ? 1 : input.kind === "substitute" ? 2 : 0).u32(gen);
      if (input.kind !== "inactive") {
        w.u32(input.kind === "command" ? input.frame.inputSeq : input.inputSeq)
          .u32(frame?.viewTick ?? 0)
          .u8(frame?.viewFraction ?? 0);
        w.u32(history?.tick ?? 0)
          .u8(history?.fraction ?? 0)
          .u8(history ? reasons.indexOf(history.reason) + 1 : 0);
        w.raw(encodeFixed(layout, input.kind === "command" ? input.frame.command : input.held));
      }
      bytes(world).set(w.bytes(), 4 + (seat - 1) * stride);
    },
  };
}
