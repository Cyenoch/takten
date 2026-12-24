import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  ByteReader,
  Delivery,
  Replicas,
  commandRecord,
  inputBytes,
  readInput,
  readPrefix,
  readSnapshot,
  snapshotBytes,
} from "@takten/net/testing";
import { advance, command, checkpoint, components, Pose, spatialWorld } from "./prediction";

function hex(s: string) {
  return new Uint8Array(Buffer.from(s.replaceAll(/\s/g, ""), "hex"));
}
const input = hex(
  "05 0a000000 e8030000 84030000 0500 3c 03000000 02000000 01000000 07000000 01000000 01 00 08000000 80 7f00 0000 0300 00 00 00000000",
);
const snapshot = hex(
  "06 0c000000 f2030000 e8030000 0100 1e 03000000 03000000 03000000 07000000 01000000 00000000 00 00 00000000 0b000000 " +
    "00".repeat(80) +
    " 0000 00 64 00 00 01 01 1e 06 08 00 00 00 " +
    "00".repeat(8) +
    "01" +
    "00".repeat(8) +
    "03 01 0c000000 00 0100 0100 00 8fff 0000 6400 0000 0000 0000 0000 0000",
);

test("reference command, canonical overlap sizes and application traffic", () => {
  const { profile } = spatialWorld("relay");
  expect(profile).toMatchObject({
    commandBytes: 12,
    selfBytes: 112,
    componentBytes: [14, 8, 24, 16, 8],
    eventBytes: [28, 36, 35, 27, 27, 27, 31, 31, 29, 24, 25],
    maxInputBytes: 140,
    snapshotBytes: 163,
  });
  const h = {
    step: 10,
    sentAt: 1000,
    echo: 900,
    echoAge: 5,
    rate: 60,
    packet: 3,
    newest: 2,
    before: 1,
  };
  const value = { ...command.substitute(), moveX: 127, buttons: 3 };
  const group = Array.from({ length: 6 }, (_, i) =>
    commandRecord(command, value, 7, i + 1, 8.5 + i),
  );
  expect(inputBytes(h, group.slice(0, 1), false)).toEqual(input);
  const r = new ByteReader(input);
  expect(r.u8()).toBe(5);
  expect(readPrefix(r)).toEqual(h);
  const packet = readInput(r, command);
  expect(packet.records[0]!.frame).toEqual({
    controlGen: 7,
    inputSeq: 1,
    viewTick: 8,
    viewFraction: 128,
    command: value,
  });
  expect([1, 3, 4, 6].map((n) => inputBytes(h, group.slice(0, n), false).length)).toEqual([
    55, 89, 106, 140,
  ]);
  expect(inputBytes(h, group.slice(0, 3), false).length * 60).toBe(5340);
  for (const [offset, bad] of [
    [43, 128],
    [48, 8],
    [49, 7],
    [37, 2],
  ] as const) {
    const bytes = input.slice();
    bytes[offset] = bad;
    expect(() => readInput(new ByteReader(bytes.subarray(28)), command)).toThrow();
  }
  const diagonal = advance(
    checkpoint.substitute(),
    { ...group[0]!.frame, command: { ...value, moveZ: 127 } },
    1 / 60,
  );
  expect(diagonal.x * diagonal.x + diagonal.z * diagonal.z).toBeCloseTo(0.01, 8);
});

test("a real component delta reproduces the 189-byte reference, including the signed coordinate and duration", () => {
  const def = spatialWorld("relay");
  const app = buildTestApp(
    createApp({ stepRate: 60, rollback: false, deterministic: false }).use(def.plugin),
  );
  const replicas = new Replicas(app.world, components);
  const eid = app.world.spawn();
  app.world.add(eid, Pose);
  replicas.add(12, eid, 0, 0);
  replicas.scan(0, 0);
  const delivery = new Delivery();
  replicas.acceptProjection(
    delivery,
    replicas.project(delivery, 1, 11, () => "near", true, 0),
    0,
    true,
  );
  delivery.receive({ packet: 1, newest: 1, before: 0 });
  app.world.set(eid, Pose, { x: -1.125, z: 1 });
  replicas.scan(0, 0);
  const records = replicas.project(delivery, 1, 11, () => "near", false, 0);
  const h = {
    step: 12,
    sentAt: 1010,
    echo: 1000,
    echoAge: 1,
    rate: 30,
    packet: 3,
    newest: 3,
    before: 3,
  };
  const state = { ...checkpoint.substitute(), stock: [30, 6, 8, 0, 0, 0], motorPhase: 1, flags: 3 };
  const self = {
    tick: 12,
    controlGen: 7,
    actorId: 11,
    ackInputSeq: 1,
    skippedMask: 0,
    queuedTicks: 0,
    eventWatermark: 0,
    correction: "normal" as const,
    state,
  };
  const encoded = snapshotBytes(
    h,
    checkpoint,
    self,
    "delta",
    records.map((r) => r.bytes),
  );
  expect(encoded.length).toBe(189);
  expect(encoded).toEqual(snapshot);
  const r = new ByteReader(snapshot);
  expect(r.u8()).toBe(6);
  expect(readPrefix(r)).toEqual(h);
  const reply = readSnapshot(r, h, checkpoint, components, false);
  expect(reply.self).toEqual(self);
  expect(reply.records[0]).toMatchObject({ id: 12, changed: 1, present: 1 });
  const first = reply.records[0]!;
  if (first.gone) throw new Error("missing pose");
  expect(first.slots[0]!.values.x).toBe(-1.13);
  expect(first.slots[1]).toBeUndefined();
  expect(() => checkpoint.encode({ ...state, health: 0 }, new Uint8Array(112))).toThrow("flags");
  expect(() =>
    command.encode({ ...command.substitute(), throwRange: 13 }, new Uint8Array(12)),
  ).toThrow("throwRange");
  expect(() => components[0]!.codec.encode({ ...first.slots[0]!.values, x: -328 }, "pose")).toThrow(
    "x",
  );
});
