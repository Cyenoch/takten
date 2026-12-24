import { expect, test } from "bun:test";
import { button, defineActions, inputPlugin, LiveInput, readInput } from "@takten/input";
import { headlessRender, Render } from "@takten/render";
import { headlessForTests } from "@takten/platform/testing";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  bool,
  defineComponent,
  eid,
  enumField,
  f32,
  f64,
  fixedArray,
  i16,
  i8,
  u8,
  u16,
  u32,
  type EntityId,
} from "@takten/ecs";
import {
  createRecorder,
  ReplayPlayer,
  replayPlugin,
  recordingFromBytes,
  recordingToBytes,
} from "@takten/replay";
import { Effect, Exit, Scope } from "effect";
import {
  defineNetMessage,
  definePredictedWorld,
  fixedLayout,
  hostWorld,
  joinWorld,
  MemoryNetwork,
  Networked,
  replicate,
  blockInput,
  netPlugin,
  type EventIdentity,
  type SeatInput,
  type InputFrame,
  type Transport,
} from "./index";
import { ByteReader, ByteWriter } from "./bytes";
import {
  controlBytes,
  readControl,
  readPrefix,
  commandRecord,
  inputBytes,
  type RoomControl,
} from "./predictionWire";
import { writeHello } from "./protocol";
import { Link } from "./link";
import { PredictionHistory } from "./predictionHistory";
import { Delivery } from "./delivery";

const Mode = enumField(["low", "high"]);
const layout = fixedLayout([
  ["axis", i8(), { hold: "movement" }],
  ["pulse", bool()],
]);
const self = fixedLayout([
  ["value", i16()],
  ["private", u16()],
]);
type Command = Parameters<typeof layout.encode>[0];
const Marker = defineComponent("Marker", {
  x: f64(),
  y: f64(),
  z: f64(),
  dx: f64(),
  dy: f64(),
  dz: f64(),
  angle: f64(),
  secret: u32(),
  local: eid(),
});
const Phase = defineComponent("Phase", { flags: u8() });
const pose = replicate(Marker, {
  fields: [
    ["x", i16(), { scale: 100 }],
    ["y", i16()],
    ["z", i16()],
    ["dx", i16()],
    ["dy", i16()],
    ["dz", i16()],
    ["angle", f64()],
  ],
  interpolate: { x: "linear", angle: "angle" },
});
const phase = replicate(Phase, { fields: [["flags", u8()]] });
const motion = {
  center: [
    [pose, "x"],
    [pose, "y"],
    [pose, "z"],
  ],
  velocity: [
    [pose, "dx"],
    [pose, "dy"],
    [pose, "dz"],
  ],
  yaw: [pose, "angle"],
  phase: [phase, "flags", 3],
  grounded: [phase, "flags", 4],
} as const;
const Result = defineNetMessage("Result", { kind: u8(), value: u16() }, { disposition: "kind" });
const Change = defineNetMessage("Change", { amount: f32() });
const options = {
  version: "example",
  command: layout,
  self,
  components: [pose, phase],
  remoteMotion: motion,
  events: [Result, Change],
  stepRate: 60,
  snapshotRate: 30,
  model: () => ({
    advance: (
      state: { value: number; private: number },
      { command }: { command: Command },
      _dt: number,
      emit: (cue: string) => void,
    ) => {
      if (command.pulse) emit("pulse");
      return { ...state, value: state.value + command.axis };
    },
  }),
};
const profile = definePredictedWorld(options);
const online = { stepRate: 60, rollback: false, deterministic: false };
const appFor = (world = profile, scope?: Scope.Scope) =>
  buildTestApp(createApp(online).use(world.plugin), scope);
const intent = { axis: 2, pulse: true };
const empty = { actorId: 0, controlGen: 0, inputSeq: 0 };

function room(extra = 0, world = profile, placed = () => true) {
  const net = new MemoryNetwork({ lossy: false });
  const clock = { now: () => net.now };
  const hostApp = appFor(world);
  const outgoing: Uint8Array[] = [];
  const server = net.host();
  let decline = false;
  const transport: Transport = {
    lossy: false,
    onEvent: (fn) => server.onEvent(fn),
    close: (reason) => server.close(reason),
    disconnect: (peer, reason) => server.disconnect(peer, reason),
    waitingBytes: () => 0,
    send(peer, bytes, reliable) {
      if (peer === 1) outgoing.push(bytes.slice());
      if (decline && bytes[0] === 6) return "dropped";
      server.send(peer, bytes, reliable);
      return "queued";
    },
  };
  const host = hostWorld(hostApp, {
    transport,
    clock,
    resolvePeerAuth: (peer) => ({
      role: "player",
      seat: peer === 2 ? 2 : 1,
      playerId: peer === 2 ? "two" : "one",
      connectionGen: peer,
    }),
  });
  const spawn = (x: number) => {
    const eid = hostApp.world.spawn();
    hostApp.world.add(eid, Marker, { x, secret: 34, local: eid, dx: 1 });
    hostApp.world.add(eid, Phase, { flags: 5 });
    const actorId = host.share(eid);
    return { eid, actorId, state: { value: 0, private: actorId * 10 } };
  };
  const a = spawn(0),
    b = spawn(-1.125);
  const others = Array.from({ length: extra }, () => spawn(1));
  const trace: { seat: number; tick: number; input: SeatInput<Command> }[] = [];
  const invalidated: number[][] = [];
  let far: EntityId | undefined;
  let hidden: EntityId | undefined;
  let ended = false;
  const unbind = world.bindHost(host, {
    placed,
    readSelf(seat) {
      return { ...(seat === 1 ? a : b), correction: ended ? "death" : undefined };
    },
    consume(seat, tick, input) {
      trace.push({ seat, tick, input });
      if (input.kind === "inactive") return;
      const actor = seat === 1 ? a : b;
      const value = input.kind === "command" ? input.frame.command : input.held;
      actor.state.value += value.axis;
      if (input.kind === "command" && value.pulse) {
        const { controlGen, inputSeq } = input.frame;
        const key = { actorId: actor.actorId, controlGen, inputSeq };
        for (let i = 0; i < 2; i++) {
          host.send(Result, { kind: 1, value: tick }, seat, key);
          host.send(Change, { amount: i + 1 }, seat, key);
        }
        host.send(Change, { amount: 0 }, 3 - seat, empty);
      }
    },
    priority(eid, seat) {
      if (eid === far) return "far";
      return eid === hidden || (seat === 2 && eid === a.eid) ? "hidden" : "near";
    },
    invalidated(...args) {
      invalidated.push(args);
    },
  });
  function join(declaration = world, scope?: Scope.Scope) {
    const app = appFor(declaration, scope);
    const end = net.join();
    const sent: Uint8Array[] = [];
    const transport: Transport = {
      lossy: false,
      onEvent: (fn) => end.onEvent(fn),
      close: (r) => end.close(r),
      disconnect: (p, r) => end.disconnect(p, r),
      waitingBytes: () => 0,
      send(p, bytes, reliable) {
        sent.push(bytes.slice());
        return end.send(p, bytes, reliable);
      },
    };
    const session = joinWorld(app, { clock, transport });
    const view = declaration.bindClient(session);
    const events: EventIdentity[] = [];
    session.onMessage(Result, (_values, _from, id) => events.push(id));
    session.onMessage(Change, (_values, _from, id) => events.push(id));
    return { app, end, session, view, events, sent };
  }
  const one = join(),
    two = join();
  const pump = (steps = 0) => {
    net.advance(0);
    hostApp.frame(steps / 60);
    net.advance(0);
    one.app.frame(0);
    two.app.frame(0);
    net.advance(0);
  };
  const load = () => {
    for (let i = 0; i < 20 && !one.view.firstTick; i++) pump();
  };
  return {
    net,
    hostApp,
    host,
    server,
    one,
    two,
    join,
    outgoing,
    transport,
    pump,
    load,
    spawn,
    a,
    b,
    others,
    trace,
    invalidated,
    unbind,
    distant: (id: EntityId) => {
      far = id;
    },
    hide: (id?: EntityId) => {
      hidden = id;
    },
    end: () => {
      ended = true;
    },
    decline: (value: boolean) => {
      decline = value;
    },
  };
}

test("fixed fields validate array lengths, offsets, scalar domains, enum order, and signed ties atomically", () => {
  const schema = fixedLayout([
    ["x", i16(), { scale: 100 }],
    ["values", fixedArray(f32(), 2)],
    ["mode", Mode],
    ["mask", u8(), { flags: ["a", "b"] }],
  ]);
  const bytes = new Uint8Array(30).subarray(5, 17);
  const data = { x: -1.125, values: [1, 2], mode: "high" as const, mask: 3 };
  schema.encode(data, bytes);
  expect(bytes.slice(0, 2)).toEqual(Uint8Array.of(143, 255));
  expect(schema.decode(bytes)).toEqual({ kind: "ok", value: { ...data, x: -1.13 } });
  const before = bytes.slice();
  for (const bad of [{ x: 400 }, { values: [1] }, { values: [1, Infinity] }, { mask: 4 }]) {
    expect(() => schema.encode({ ...data, ...bad }, bytes)).toThrow();
    expect(bytes).toEqual(before);
  }
  expect(schema.decode(bytes.subarray(0, 9))).toEqual({
    kind: "malformed",
    field: "values",
    offset: 6,
  });
  expect(schema.decode(new Uint8Array(13))).toMatchObject({
    kind: "malformed",
    field: "$end",
    offset: 12,
  });
  bytes[10] = 2;
  expect(schema.decode(bytes)).toEqual({ kind: "malformed", field: "mode", offset: 10 });
  bytes[10] = 1;
  bytes[11] = 128;
  expect(schema.decode(bytes)).toMatchObject({ kind: "malformed", field: "mask" });
  expect(() => replicate(Marker, { fields: [["local", u32()]] })).toThrow("Marker.local");
  expect(() =>
    replicate(defineComponent("Refs", { all: fixedArray(eid(), 3) }), {
      fields: [["all", fixedArray(u32(), 3)]],
    }),
  ).toThrow("Refs.all");
  expect(() => fixedLayout([["a", u8(), { max: 256 }]])).toThrow("255");
});

test("registration checks protocol semantics, slot counts, layout budgets and fixed-step configuration", () => {
  const fingerprint = (simulation: readonly string[]) =>
    definePredictedWorld({ ...options, simulation }).fingerprint;
  expect(
    new Set([fingerprint(["a", "bc"]), fingerprint(["ab", "c"]), fingerprint(["a", "bd"])]).size,
  ).toBe(3);
  expect(definePredictedWorld({ ...options, events: [Change, Result] }).fingerprint).not.toBe(
    profile.fingerprint,
  );
  expect(
    definePredictedWorld({ ...options, remoteMotion: { ...motion, grounded: [phase, "flags", 8] } })
      .fingerprint,
  ).not.toBe(profile.fingerprint);
  expect(() =>
    definePredictedWorld({
      ...options,
      remoteMotion: { ...motion, grounded: [phase, "flags", 2] },
    }),
  ).toThrow("remoteMotion.grounded");
  expect(() =>
    definePredictedWorld({ ...options, remoteMotion: { ...motion, yaw: [pose, "secret"] } }),
  ).toThrow("remoteMotion.yaw");
  expect(() =>
    definePredictedWorld({ ...options, remoteMotion: { ...motion, phase: [phase, "flags", 5] } }),
  ).toThrow("remoteMotion.phase");
  expect(() => definePredictedWorld({ ...options, components: [pose, pose] })).toThrow(
    "components[1]",
  );
  const extra = Array.from({ length: 13 }, (_, i) =>
    replicate(defineComponent("Slot" + i, { n: u8() }), { fields: [["n", u8()]] }),
  );
  const events = Array.from({ length: 256 }, (_, i) => defineNetMessage("Event" + i, { n: u8() }));
  expect(
    definePredictedWorld({
      ...options,
      version: "a".repeat(255),
      components: [pose, phase, ...extra.slice(1)],
      events: events.slice(1),
    }).profile.eventBytes.length,
  ).toBe(255);
  expect(() => definePredictedWorld({ ...options, version: "a".repeat(256) })).toThrow("255");
  expect(() => definePredictedWorld({ ...options, components: [pose, phase, ...extra] })).toThrow(
    "14",
  );
  expect(() => definePredictedWorld({ ...options, events })).toThrow("255");
  expect(() =>
    definePredictedWorld({
      ...options,
      events: [defineNetMessage("Large", { n: fixedArray(u8(), 2027) })],
    }),
  ).toThrow("2047");
  expect(() =>
    definePredictedWorld({
      ...options,
      self: fixedLayout([["n", fixedArray(u8(), 2048)]]),
      model: () => ({ advance: (state) => state }),
    }),
  ).toThrow("2048");
  for (const bad of [{ stepRate: 30 }, { rollback: true }, { deterministic: true }])
    expect(() => createApp({ ...online, ...bad }).use(profile.plugin)).toThrow("predicted world");
  const sync = (seats: number) =>
    netPlugin({
      seats,
      mode: "lockstep",
      version: "v",
      input: blockInput({ name: "Sync", seats: 16, byteLength: 1, sample: () => {} }),
    });
  expect(() => sync(16)).not.toThrow();
  expect(() => sync(32)).toThrow("16");
  expect(() => createApp(online).use(profile.plugin).use(sync(2))).toThrow("deterministic");
  const encoded = (order: readonly [string, string]) =>
    definePredictedWorld({
      ...options,
      command: fixedLayout([["mode", enumField(order)]]),
      model: () => ({ advance: (state) => state }),
    });
  expect(encoded(["low", "high"]).fingerprint).not.toBe(encoded(["high", "low"]).fingerprint);
  expect(encoded(["low", "high"]).profile.maxInputBytes).toBe(74);
});

test("28-byte header and seven controls have independent little-endian fixtures, ACK domains and timestamp wrap", () => {
  const controls: RoomControl[] = [
    { op: "ping", nonce: 9 },
    { op: "pong", nonce: 9 },
    { op: "ready", versionCode: 9 },
    { op: "start", firstTick: 9 },
    { op: "resync", reason: 9 },
    { op: "baselineApplied", tick: 9 },
    { op: "retire", nextGen: 9 },
  ];
  const header = {
    step: 12,
    sentAt: 1010,
    echo: 1000,
    echoAge: 1,
    rate: 30,
    packet: 3,
    newest: 3,
    before: 3,
  };
  controls.forEach((c, i) => {
    const fixture = new Uint8Array(
      Buffer.from(
        "070c000000f2030000e803000001001e0300000003000000030000000" + i + "0700000009000000",
        "hex",
      ),
    );
    expect(fixture.length).toBe(37);
    expect(controlBytes(header, 7, c)).toEqual(fixture);
    const r = new ByteReader(fixture.subarray(1));
    expect(readPrefix(r)).toEqual(header);
    expect(readControl(r)).toEqual({ op: c.op, gen: 7, value: 9 });
  });
  const link = new Link(0, 60, 0);
  link.receiveTiming({ ...header, sentAt: 0xfffffff0 }, 1001);
  expect(link.receiveTiming({ ...header, sentAt: 5, echo: 0xfffffffe }, 0x100000005)).toBe(true);
  const delivery = new Delivery();
  expect(() => delivery.validate(header)).toThrow("unsent");
  expect(delivery.outgoing()).toEqual({ packet: 1, newest: 0, before: 0 });
});

test("two authenticated controllers predict, consume once in seat order and receive independent checkpoints and outcomes", () => {
  const r = room();
  const { one, two, host, a, b } = r;
  expect(() => one.view.submit(intent, 0)).toThrow("start");
  r.load();
  expect(one.view.firstTick).toBe(2);
  expect(one.view.state()).toEqual({ value: 0, private: 10 });
  expect(two.view.state()?.private).toBe(20);
  expect(one.session.entity(a.actorId)).toBeDefined();
  expect(two.session.entity(a.actorId)).toBeUndefined();
  const remote = one.session.entity(b.actorId)!;
  expect(one.app.world.getField(remote, Marker, "x")).toBe(-1.13);
  expect(one.app.world.getField(remote, Marker, "secret")).toBe(0);
  expect(one.app.world.getField(remote, Networked, "owner")).toBe(0);
  expect(() => host.setOwner(a.eid, 1)).toThrow("host-owned");
  expect(() => host.send(Change, { amount: 1 })).toThrow("recipient");
  expect(() => one.session.send(Change, { amount: 1 })).toThrow("host");
  const cues: string[] = [];
  one.view.onCue((c) => cues.push(c));
  for (let i = 0; i < 3; i++) one.view.submit({ ...intent, pulse: i === 0 }, 8.503);
  expect(one.sent.filter((b) => b[0] === 5).map((b) => b.length)).toEqual([45, 52, 59]);
  expect(one.view.state()?.value).toBe(6);
  r.pump(1);
  expect(r.trace.map((t) => [t.seat, t.input.kind])).toEqual([
    [1, "inactive"],
    [2, "inactive"],
  ]);
  r.pump(1);
  expect(one.view.checkpoint()).toMatchObject({ ackInputSeq: 1, queuedTicks: 2, skippedMask: 0 });
  expect(one.events.map((e) => e.eventSeq)).toEqual([1, 2, 3]);
  expect(two.events).toEqual([{ ...empty, eventSeq: 1, tick: 2 }]);
  expect(cues).toEqual(["pulse"]);
  expect(one.view.state()?.value).toBe(6);
  expect(r.outgoing.findIndex((bytes) => bytes[0] === 4)).toBeLessThan(
    r.outgoing.findLastIndex((bytes) => bytes[0] === 6),
  );
  r.pump(2);
  expect(a.state.value).toBe(6);
  expect(one.view.checkpoint()?.ackInputSeq).toBe(3);
  r.end();
  r.pump(2);
  expect(one.view.firstTick).toBeUndefined();
  expect(() => one.view.submit(intent, 0)).toThrow("start");
});

test("early overlap, substitutions, missing slots and depth reset are independent of transport receipts", () => {
  const r = room();
  r.load();
  r.one.view.submit(intent, 0);
  r.pump(2);
  r.pump(2);
  expect(r.one.view.checkpoint()).toMatchObject({ ackInputSeq: 3, skippedMask: 3 });
  r.pump(1);
  const inputs = r.trace.filter((t) => t.seat === 1).map((t) => t.input);
  expect(inputs.slice(-3)).toEqual(
    [2, 2, 0].map((axis, i) => ({
      kind: "substitute",
      inputSeq: i + 2,
      held: { axis, pulse: false },
    })),
  );
  expect(r.one.view.firstTick).toBeUndefined();
  expect(r.invalidated).toContainEqual([1, 1, 2, 4]);
  r.load();
  expect(r.one.view.checkpoint()?.controlGen).toBe(2);
  for (let i = 0; i < 8; i++) r.one.view.submit({ ...intent, pulse: i === 2 }, 0);
  r.pump(2);
  r.one.view.submit(intent, 0, true);
  r.pump(1);
  r.one.view.submit(intent, 0, true);
  r.pump(1);
  expect(r.invalidated).toContainEqual([1, 2, 4, 10]);
  expect(
    r.one.events.filter((event) => event.controlGen === 2).map((event) => event.inputSeq),
  ).toEqual([3, 3, 3]);
  expect(r.one.view.firstTick).toBeUndefined();
});

test("bad repeats, forged directions, future windows and stale handshakes isolate the offending peer", () => {
  const r = room();
  r.load();
  r.one.view.submit(intent, 0);
  r.pump();
  const changed = r.one.sent.at(-1)!.slice();
  changed[16] = changed[16]! + 1;
  changed[43] = 5;
  r.one.end.send(0, changed, true);
  r.pump();
  expect(r.one.session.reason).toContain("conflicting");
  expect(r.two.session.status).toBe("playing");
  const old = r.join(definePredictedWorld({ ...options, version: "prior" }));
  r.net.advance(0);
  expect(old.session.reason).toContain("version");
  const back = r.join();
  for (let i = 0; i < 4; i++) {
    r.pump();
    back.app.frame(0);
  }
  expect(back.view.firstTick).toBeDefined();
  back.end.send(0, Uint8Array.of(3), true);
  r.pump();
  expect(back.session.status).toBe("lost");
  const fresh = room();
  fresh.load();
  for (let i = 0; i < 9; i++) fresh.one.view.submit(intent, 0);
  fresh.pump();
  expect(fresh.one.view.firstTick).toBeUndefined();
  expect(fresh.a.state.value).toBe(0);
  const spoof = fresh.net.join();
  fresh.net.advance(0);
  const hello = new ByteWriter();
  writeHello(hello, { client: "one", spectator: true, fingerprint: profile.fingerprint });
  spoof.send(0, hello.bytes(), true);
  fresh.net.advance(0);
  expect(fresh.one.session.status).toBe("playing");
});

test("bad last fields, trailing bytes and impossible ACKs preserve the committed client view", () => {
  for (const fault of ["truncated", "trailing", "ack", "mask"]) {
    const r = room();
    r.load();
    const { one } = r;
    const before = one.view.state(),
      remote = one.session.entity(2);
    const prior = one.view.checkpoint();
    const w = new ByteWriter()
      .u8(6)
      .u32(2)
      .u32(1)
      .u32(1)
      .u16(1)
      .u8(30)
      .u32(20)
      .u32(fault === "ack" ? 400 : 0)
      .u32(0)
      .u32(1)
      .u32(1)
      .u32(0)
      .u8(0)
      .u8(0)
      .u32(0)
      .u32(1)
      .u16(77)
      .u16(4)
      .u8(2)
      .u32(2)
      .u8(2)
      .u32(3)
      .u8(1)
      .u8(0)
      .u8(0)
      .u16(1)
      .u16(fault === "mask" ? 8 : 2)
      .u16(2)
      .u8(0);
    if (fault !== "truncated") w.u8(3);
    if (fault === "trailing") w.u8(0);
    r.server.send(1, w.bytes(), true);
    r.pump();
    expect(one.session.status).toBe("lost");
    expect(one.view.state()).toEqual(before);
    expect(one.view.checkpoint()).toEqual(prior);
    expect(one.session.entity(2)).toBe(remote);
    expect(one.session.entity(3)).toBeUndefined();
  }
});

test("all motion phases, independent contact and discontinuities use declared labels and retained slots", () => {
  const r = room();
  r.load();
  const { one, b, hostApp, host } = r;
  let tick = 0;
  for (const phase of ["placement", "supported", "rising", "falling"])
    for (const grounded of [false, true]) {
      const flags = (tick / 4) | 0 | (grounded ? 4 : 0);
      hostApp.world.setField(b.eid, Phase, "flags", flags);
      one.view.submit(intent, tick);
      one.view.submit(intent, tick);
      r.pump(2);
      tick += 2;
      expect(one.view.sampleRemote(2, tick)).toMatchObject({
        phase,
        grounded,
        actorId: 2,
        jump: 0,
      });
    }
  host.jump(b.eid);
  host.jump(b.eid);
  one.view.submit(intent, tick);
  r.pump(2);
  expect(one.view.sampleRemote(2, tick + 2)?.jump).toBe(2);
  expect(one.view.sampleRemote(2, tick)).toBeUndefined();
  hostApp.world.remove(b.eid, Phase);
  r.pump(2);
  expect(one.view.sampleRemote(2, tick + 4)).toBeUndefined();
});

test("a declined update stays due, a removal costs five bytes and returning before an ACK forces a fresh header", () => {
  const r = room();
  r.load();
  r.one.view.submit(intent, 0);
  r.one.view.submit(intent, 0);
  r.decline(true);
  r.hostApp.world.setField(r.b.eid, Marker, "x", 3);
  r.pump(2);
  expect(r.one.view.sampleRemote(2, 2)?.center.x).toBe(-1.13);
  r.decline(false);
  r.pump();
  expect(r.one.view.sampleRemote(2, 2)?.center.x).toBe(3);
  r.hide(r.b.eid);
  r.pump(2);
  expect(r.one.view.firstTick).toBe(2);
  expect(r.outgoing.at(-1)?.length).toBe(60);
  expect(r.one.session.entity(2)).toBeUndefined();
  r.hide();
  r.one.view.submit(intent, 4);
  r.pump(2);
  expect(r.one.view.sampleRemote(2, 6)?.center.x).toBe(3);
});

test("a frozen multipart baseline, interleaved event and subsequent delta publish at complete boundaries", () => {
  const r = room(170);
  r.pump();
  expect(r.one.session.entity(2)).toBeUndefined();
  expect(r.one.view.state()).toBeUndefined();
  r.hostApp.world.setField(r.b.eid, Marker, "x", 4);
  r.host.send(Change, { amount: 22 }, 1, empty);
  r.pump();
  expect(r.one.view.sampleRemote(2, 0)?.center.x).toBe(-1.13);
  expect(r.one.events.length).toBe(1);
  r.pump();
  expect(r.one.view.sampleRemote(2, 0)?.center.x).toBe(4);
  expect(
    r.outgoing
      .filter((b) => b[0] === 6)
      .map((b) => b.length)
      .every((n) => n <= 4096),
  ).toBe(true);
  r.one.view.resync(8);
  r.pump();
  r.net.advance(1001);
  r.one.app.frame(0);
  expect(r.one.view.firstTick).toBeUndefined();
  expect(r.one.view.sampleRemote(2, 0)?.center.x).toBe(4);
});

test("a delayed baseline tail after assembly timeout leaves the previous view until recovery", () => {
  const r = room(170);
  r.load();
  const previous = r.one.view.checkpoint();
  r.a.state.private = 42;
  r.one.view.resync(8);
  r.pump();
  // The host accepted the last part in time, but it arrives after the client deadline.
  const normal = r.net.conditions;
  r.net.conditions = { ...normal, latency: 1001 };
  r.hostApp.frame(0);
  r.net.conditions = normal;
  r.net.advance(1000);
  r.one.app.frame(0);
  r.net.advance(1);
  r.one.app.frame(0);
  expect(r.one.session.status).toBe("playing");
  expect(r.one.view.checkpoint()).toEqual(previous);
  expect(r.one.view.firstTick).toBeUndefined();
  r.a.state.private = 77;
  r.load();
  expect(r.one.view.checkpoint()).toMatchObject({ controlGen: 3, state: { private: 77 } });
  expect(r.one.view.submit(intent, 0).inputSeq).toBe(1);
});

test("a scan for another player preserves removals for the unsent baseline tail", () => {
  const r = room(109);
  r.load();
  // Only the second player freezes this new actor, after 109 full entries.
  const actor = r.spawn(5);
  r.two.view.resync(8);
  r.pump();
  expect(r.two.session.entity(actor.actorId)).toBeUndefined();
  r.hostApp.world.destroyImmediate(actor.eid);
  r.pump(2);
  expect(r.one.session.entity(actor.actorId)).toBeUndefined();
  expect(r.two.session.entity(actor.actorId)).toBeDefined();
  r.pump();
  expect(r.two.session.entity(actor.actorId)).toBeUndefined();
  expect(r.two.view.firstTick).toBeDefined();
});

test("binding isolates rooms, handles synchronous connect and frees a client on scope exit", () => {
  let models = 0;
  const declared = definePredictedWorld({
    ...options,
    model: () => {
      models++;
      return options.model();
    },
  });
  const a = room(0, declared),
    b = room(0, declared);
  a.load();
  b.load();
  expect(models).toBe(4);
  expect(() => declared.bindClient(b.one.session)).toThrow("already bound");
  a.unbind();
  a.unbind();
  b.one.view.submit(intent, 0);
  b.pump(2);
  expect(b.one.events[0]?.eventSeq).toBe(1);
  let sent = 0,
    retired = 0;
  const scope = Scope.makeUnsafe();
  const app = appFor(declared, scope);
  const transport: Transport = {
    lossy: false,
    send: () => {
      sent++;
      return "accepted";
    },
    waitingBytes: () => 0,
    disconnect: () => {},
    close: () => {},
    onEvent(fn) {
      fn({ type: "connect", peer: 0 });
      return () => {
        retired++;
      };
    },
  };
  const client = joinWorld(app, { transport, clock: { now: () => 0 } });
  expect(sent).toBe(0);
  declared.bindClient(client);
  expect(sent).toBe(1);
  expect(models).toBe(5);
  Effect.runSync(Scope.close(scope, Exit.void));
  client.close();
  expect(retired).toBe(1);
  const other = joinWorld(appFor(declared), { transport, clock: { now: () => 0 } });
  expect(() => profile.bindClient(other)).toThrow("declaration");
  expect(sent).toBe(1);
});

test("late observer failure publishes no candidate action or subsequent catch-up step", () => {
  const r = room();
  r.load();
  r.one.view.submit(intent, 0);
  r.pump(1);
  r.hostApp.onAfterStep(() => {
    throw new Error("late failure");
  });
  const before = r.outgoing.length;
  expect(() => r.pump(3)).toThrow("late failure");
  expect(r.outgoing.length).toBe(before);
  expect(r.trace.at(-1)?.tick).toBe(2);
});

test("stale generation ignores even a forged ACK, exact 8th record fits and a hole has zero depth", () => {
  const r = room();
  r.load();
  const original = r.one.end.send.bind(r.one.end);
  r.one.end.send = (peer, bytes, reliable) => {
    if (bytes[0] !== 5) return original(peer, bytes, reliable);
    const h = readPrefix(new ByteReader(bytes.subarray(1)));
    const seq = h.packet === 3 ? 8 : 1;
    return original(peer, inputBytes(h, [commandRecord(layout, intent, 1, seq, 0)], false), true);
  };
  r.one.view.submit(intent, 0);
  r.one.view.submit(intent, 0);
  r.pump(2);
  expect(r.one.session.reason).toBeUndefined();
  expect(r.one.view.checkpoint()?.queuedTicks).toBe(0);
  r.one.view.resync(9);
  r.pump();
  r.load();
  original(
    0,
    inputBytes(
      { step: 0, sentAt: 1, echo: 0, echoAge: 1, rate: 60, packet: 40, newest: 1000, before: 0 },
      [commandRecord(layout, intent, 1, 2, 0)],
      false,
    ),
    true,
  );
  r.pump();
  expect(r.one.session.status).toBe("playing");
});

// Compile the public call sites as an actual game would.
function typeCheck(view: ReturnType<typeof profile.bindClient>) {
  // @ts-expect-error wrong command field type
  view.submit({ axis: "2", pulse: true }, 0);
  // @ts-expect-error wrong cue consumer
  view.onCue((cue: number) => void cue);
  // @ts-expect-error private checkpoint is not a command
  const command: Command = view.state()!;
  return command;
}
void typeCheck;

test("authority recording replays resolved inputs, substitution, control replacement and chosen fractions without a connection", () => {
  const { authority } = profile;
  const config = {
    inputs: [authority.resource],
    codeHash: profile.fingerprint,
    contentHash: "rules",
    strictInputs: true,
    committed: true as const,
  };
  const recorder = createRecorder(config);
  const build = (record: boolean) => {
    const outcomes: string[] = [];
    const builder = createApp({ ...online, seed: 88 })
      .use(profile.plugin)
      .use(authority.plugin)
      .use(replayPlugin);
    if (record) builder.use(recorder.plugin);
    builder.system("update", "consume", ({ world }) => () => {
      const { controlGen, input, history } = authority.read(world, 1);
      if (input.kind === "inactive") return;
      const id = world.query(Marker).first();
      const command = input.kind === "command" ? input.frame.command : input.held;
      const position = world.getField(id, Marker, "x") + command.axis;
      world.setField(id, Marker, "x", position);
      outcomes.push([controlGen, input.kind, history?.fraction, position].join("/"));
    });
    const app = buildTestApp(builder);
    const eid = app.world.spawn();
    app.world.add(eid, Marker);
    return { app, eid, outcomes };
  };
  const live = build(true),
    network = new MemoryNetwork({ lossy: false }),
    clock = { now: () => network.now };
  const host = hostWorld(live.app, {
    transport: network.host(),
    clock,
    resolvePeerAuth: (connectionGen) => ({
      playerId: "one",
      role: "player",
      seat: 1,
      connectionGen,
    }),
  });
  const actorId = host.share(live.eid);
  profile.bindHost(host, {
    consume() {},
    readSelf: () => ({ actorId, state: self.substitute() }),
    priority: () => "near",
    selectHistory: (_seat, _tick, input) =>
      input.kind === "command" ? { tick: 0, fraction: 19, reason: "clipped" } : undefined,
  });
  for (let generation = 1; generation <= 2; generation++) {
    const client = appFor();
    const view = profile.bindClient(joinWorld(client, { transport: network.join(), clock }));
    for (let i = 0; i < 2; i++) {
      network.advance(0);
      live.app.frame(0);
      network.advance(0);
      client.frame(0);
    }
    view.submit(intent, 0);
    network.advance(0);
    live.app.frame(3 / 60);
  }
  const recording = recordingFromBytes(recordingToBytes(recorder.recording()));
  authority.verify(recording);
  expect(live.outcomes).toEqual([
    "1/command/19/2",
    "1/substitute//4",
    "2/command/19/6",
    "2/substitute//8",
  ]);
  for (const stepsPerFrame of [1, 2]) {
    const offline = build(false);
    offline.app.world.add(offline.eid, Networked, { id: actorId });
    const replay = new ReplayPlayer(offline.app, recording, config);
    offline.app.setStepper(() => {
      let steps = 0;
      while (steps < stepsPerFrame && replay.step()) steps++;
      return { steps, alpha: 0 };
    });
    for (let i = 0; i < 6 / stepsPerFrame; i++) offline.app.frame(stepsPerFrame / 60);
    expect(replay.atEnd).toBe(true);
    expect(replay.divergence).toBeNull();
    expect(offline.outcomes).toEqual(live.outcomes);
    replay.dispose();
  }
  expect(() => authority.verify({ ...recording, steps: recording.steps.slice(1) })).toThrow(
    "tick 1",
  );
  expect(() => authority.verify({ ...recording, inputs: [] })).toThrow("authority");
  expect(() =>
    definePredictedWorld({ ...options, version: "another" }).authority.verify(recording),
  ).toThrow("fingerprint");
  live.app.onAfterStep(() => {
    throw new Error("late");
  });
  expect(() => live.app.step()).toThrow("late");
  expect(recorder.recording().steps).toHaveLength(6);
});

test("baseline capacity, corrupted tails and duplicate actors leave no partial installation", () => {
  // Each entry costs 37 bytes, 109 entries per 4096-byte part after the fixed checkpoint.
  const r = room(871);
  r.load();
  expect(r.outgoing.filter((b) => b[0] === 6 && b.length > 2048)).toHaveLength(8);
  expect(r.one.session.entity(873)).toBeDefined();
  const oversized = room(872);
  expect(() => oversized.pump()).toThrow("8 parts");
  for (const fault of ["tick", "duplicate", "tail"]) {
    const session = room(170);
    session.pump();
    const packet = session.outgoing.at(-1)!.slice();
    packet[16] = 2;
    packet[41] = 2;
    if (fault === "tick") packet[1] = 8;
    if (fault === "tail") packet[41] = 1;
    session.server.send(1, packet, true);
    session.net.advance(0);
    session.one.app.frame(0);
    expect(session.one.session.status).toBe("lost");
    expect(session.one.view.state()).toBeUndefined();
    expect(session.one.session.entity(2)).toBeUndefined();
  }
});

test("bounded event and inbound queues reject a stalled recipient independently", () => {
  const r = room();
  r.load();
  for (let i = 0; i < 128; i++) r.host.send(Change, { amount: i }, 1, empty);
  expect(r.host.players).toHaveLength(3);
  r.host.send(Change, { amount: 128 }, 1, empty);
  r.net.advance(0);
  expect(r.one.session.reason).toContain("capacity");
  expect(r.two.session.status).toBe("playing");
  for (const n of [1, 1024]) {
    const other = room();
    other.load();
    for (let i = 0; i < 64; i++) other.server.send(1, new Uint8Array(n), true);
    other.net.advance(0);
    expect(other.one.session.status).toBe("playing");
    other.server.send(1, Uint8Array.of(6), true);
    other.net.advance(0);
    expect(other.one.session.reason).toContain("inbound queue");
  }
});

test("three hundred commands stay bounded across packet history wrap, neutral suppression and frame batching", () => {
  const r = room();
  r.load();
  r.one.app.registerStepHook("sample", () => r.one.view.submit(intent, 0));
  for (let i = 0; i < 75; i++) {
    r.one.app.frame(4 / 60);
    r.pump(4);
  }
  expect(r.one.session.status).toBe("playing");
  expect(r.one.sent.filter((b) => b[0] === 5).at(-1)?.length).toBe(80);
  expect(r.one.view.checkpoint()?.ackInputSeq).toBe(299);
  r.one.view.submit(intent, 0, true);
  r.pump(2);
  expect(r.a.state.value).toBe(600);
});

test("a second motion layout with reordered slots, explicit absence and binding-only drift", () => {
  const spatial = replicate(Marker, {
    fields: [
      ["angle", f64()],
      ["z", f64()],
      ["dx", i16()],
      ["x", i16(), { scale: 100 }],
      ["dz", f64()],
      ["y", i16()],
      ["dy", i16()],
    ],
    interpolate: { angle: "angle", x: "linear" },
  });
  const binding = {
    center: [
      [spatial, "x"],
      [spatial, "y"],
      [spatial, "z"],
    ],
    velocity: [
      [spatial, "dx"],
      [spatial, "dy"],
      [spatial, "dz"],
    ],
    yaw: [spatial, "angle"],
    phase: [phase, "flags", 48],
    grounded: [phase, "flags", 128],
  } as const;
  const alternate = definePredictedWorld({
    ...options,
    components: [phase, spatial],
    remoteMotion: binding,
  });
  const r = room(0, alternate);
  r.hostApp.world.setField(r.b.eid, Phase, "flags", 144);
  r.load();
  const normal = room();
  normal.load();
  expect(r.one.view.sampleRemote(2, 0)).toEqual(normal.one.view.sampleRemote(2, 0));
  const absent = room(0, definePredictedWorld({ ...options, remoteMotion: undefined }));
  absent.load();
  expect(absent.one.view.sampleRemote(2, 0)).toBeUndefined();
  const mismatch = r.join(
    definePredictedWorld({
      ...options,
      components: [phase, spatial],
      remoteMotion: { ...binding, grounded: [phase, "flags", 64] },
    }),
  );
  r.net.advance(0);
  expect(mismatch.session.reason).toContain("version");
  expect(r.one.session.status).toBe("playing");
  const old = room(0, definePredictedWorld({ ...options, version: "old" }));
  old.load();
  expect(old.one.view.submit(intent, 1).inputSeq).toBe(1);
  const future = old.join(profile);
  old.net.advance(0);
  expect(future.session.reason).toContain("version");
});

test("a reset keeps the connection alive while the replacement actor awaits placement", () => {
  let placed = true;
  const r = room(0, profile, () => placed);
  r.load();
  placed = false;
  r.one.view.resync(7);
  r.pump();
  for (let i = 0; i < 6; i++) {
    r.net.advance(1000);
    r.pump();
  }
  expect(r.one.session.status).toBe("playing");
  expect(r.one.view.firstTick).toBeUndefined();
  expect(r.hostApp.stepIndex).toBe(0);
  placed = true;
  r.load();
  expect(r.one.view.submit(intent, 0)).toMatchObject({ controlGen: 2, inputSeq: 1 });
  r.pump(2);
  expect(r.one.view.checkpoint()?.ackInputSeq).toBe(1);
});

test("session conflicts fail before Hello, and a five-second quiet link expires without a simulation step", () => {
  const net = new MemoryNetwork(),
    clock = { now: () => net.now },
    transport = net.host();
  const app = appFor();
  const resolvePeerAuth = () => ({ role: "player" as const, connectionGen: 1, playerId: "one" });
  expect(() => hostWorld(app, { transport, clock, resolvePeerAuth, rate: 22 })).toThrow(
    "snapshotRate",
  );
  expect(() =>
    hostWorld(app, { transport, clock, resolvePeerAuth, isVisible: () => true }),
  ).toThrow("priority");
  expect(() => hostWorld(app, { transport, clock, resolvePeerAuth, maxPlayers: 65 })).toThrow("64");
  const host = hostWorld(app, { transport, clock, resolvePeerAuth, maxPlayers: 64 });
  expect(() => Reflect.apply(profile.bindClient, profile, [host])).toThrow("wrong prediction role");
  const r = room();
  r.load();
  r.net.advance(1000);
  r.hostApp.frame(0);
  expect(r.outgoing.at(-1)?.[28]).toBe(0);
  r.net.advance(4000);
  r.hostApp.frame(0);
  r.net.advance(0);
  expect(r.one.session.reason).toContain("timed out");
  expect(r.hostApp.stepIndex).toBe(0);
});

test("ordinary snapshots fit the target, prioritize removals and resume deferred absolute versions", () => {
  const r = room(100);
  r.load();
  for (const actor of r.others) r.hostApp.world.setField(actor.eid, Marker, "x", 2);
  r.hide(r.b.eid);
  r.one.view.submit(intent, 0);
  r.pump(2);
  const first = r.outgoing.at(-1)!;
  expect(first.length).toBeLessThanOrEqual(1232);
  expect(first[59]).toBe(2);
  expect(r.one.view.sampleRemote(102, 2)?.center.x).toBe(1);
  for (let i = 0; i < 3; i++) {
    r.one.view.submit(intent, 0);
    r.one.view.submit(intent, 0);
    r.pump(2);
  }
  expect(r.one.view.sampleRemote(102, 8)?.center.x).toBe(2);
});

test("equal input acknowledgment publishes changed private state and late results keep their original action key", () => {
  const r = room();
  r.load();
  r.a.state.private = 66;
  r.host.send(Change, { amount: 19 }, 1, { actorId: 1, controlGen: 1, inputSeq: 7 });
  r.end();
  r.pump(2);
  const ack = r.one.view.checkpoint()?.ackInputSeq;
  const corrections: number[] = [];
  r.one.view.onCorrection((_, state) => corrections.push(state.private));
  r.a.state.private = 18;
  r.hostApp.frame(2 / 60);
  r.a.state.private = 2;
  r.hostApp.frame(2 / 60);
  r.net.advance(0);
  r.one.app.frame(0);
  expect(corrections).toEqual([2]);
  expect(r.one.view.checkpoint()).toMatchObject({
    ackInputSeq: ack,
    correction: "death",
    state: { private: 2 },
  });
  r.one.view.resync(9);
  r.pump();
  r.pump();
  expect(r.one.view.firstTick).toBeUndefined();
  expect(r.one.events).toHaveLength(1);
  r.host.send(Result, { kind: 8, value: 44 }, 1, { actorId: 1, controlGen: 1, inputSeq: 7 });
  r.pump();
  expect(r.one.events.at(-1)).toMatchObject({ eventSeq: 2, controlGen: 1, inputSeq: 7 });
});

test("maximum single-event, aggregate byte and command limits use complete records", () => {
  const maximum = defineNetMessage("Chunk", { n: fixedArray(u8(), 2026) });
  const remainder = defineNetMessage("Remainder", { n: fixedArray(u8(), 8) });
  const declaration = definePredictedWorld({
    ...options,
    events: [Result, Change, maximum, remainder],
  });
  const r = room(0, declaration);
  r.load();
  const input = { n: Array<number>(2026).fill(0) };
  r.host.send(maximum, input, 1, empty);
  r.pump();
  expect(r.outgoing.at(-1)?.length).toBe(2048);
  for (let i = 0; i < 8; i++) r.host.send(maximum, input, 1, empty);
  expect(r.host.players.length).toBe(3);
  r.host.send(remainder, { n: Array<number>(8).fill(0) }, 1, empty);
  r.net.advance(0);
  expect(r.one.session.status).toBe("lost");
  expect(r.two.session.status).toBe("playing");
  expect(() =>
    definePredictedWorld({
      ...options,
      command: fixedLayout([["n", fixedArray(u8(), 331)]]),
      model: () => ({ advance: (s) => s }),
    }),
  ).toThrow("batchBytes");
  const other = room();
  other.load();
  other.server.send(1, new Uint8Array(65536), true);
  other.net.advance(0);
  expect(other.one.session.status).toBe("playing");
  other.server.send(1, Uint8Array.of(7), true);
  other.net.advance(0);
  expect(other.one.session.reason).toContain("inbound queue");
});

test("a frozen quota stops after one committed step and a changed outcome tail never dispatches the prefix", () => {
  const r = room();
  r.load();
  let frozen = false;
  r.hostApp.setStepper(() => {
    let steps = 0;
    while (steps < 3 && !frozen) {
      r.hostApp.step();
      steps++;
    }
    return { steps, alpha: 0 };
  });
  r.hostApp.onAfterStep(
    () => {
      frozen = true;
    },
    { committed: true },
  );
  r.pump(3);
  expect(r.hostApp.stepIndex).toBe(1);
  expect(r.trace).toHaveLength(2);
  const bytes = new ByteWriter().u8(4).u8(1).u32(1).u32(1).u32(0).u32(0).u32(0).u32(0).u8(1).u32(2);
  r.server.send(1, bytes.bytes(), true);
  r.net.advance(0);
  r.one.app.frame(0);
  expect(r.one.events).toEqual([]);
  expect(r.one.session.status).toBe("lost");
});

test("overlapping checkpoints replay the latest suffix once before sampling, keeping every outcome", () => {
  const r = room();
  r.load();
  const { one } = r;
  const cues: string[] = [];
  one.view.onCue((c) => cues.push(c));
  for (let i = 0; i < 6; i++) one.view.submit(intent, 0);
  r.net.advance(0);
  r.a.state.private = 41;
  r.hostApp.frame(2 / 60);
  r.a.state.private = 52;
  r.hostApp.frame(2 / 60);
  r.net.advance(0);
  const before = one.sent.length;
  const corrections = one.view.stats().corrections;
  one.app.frame(0);
  expect(one.view.state()).toEqual({ value: 12, private: 52 });
  expect(one.view.stats()).toMatchObject({ replayedSteps: 3, corrections: corrections + 1 });
  expect(one.events.map((e) => e.eventSeq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(cues).toHaveLength(6);
  expect(one.sent).toHaveLength(before);
});

test("a pending suffix stages eight records per frame without exposing partial state or duplicating effects", () => {
  for (const count of [12, 16, 17, 32, 33]) {
    const r = room(0, definePredictedWorld({ ...options, snapshotRate: 60 }));
    r.load();
    const { one } = r;
    let cues = 0;
    one.view.onCue(() => cues++);
    // Queue an earlier authoritative delta before new input leaves this client.
    r.a.state.private = 99;
    r.hostApp.frame(1 / 60);
    r.net.advance(0);
    for (let i = 0; i < Math.min(count, 32); i++) one.view.submit(intent, 1);
    if (count === 33) {
      expect(() => one.view.submit(intent, 1)).toThrow("overrun");
      expect(one.view.firstTick).toBeUndefined();
      expect(one.view.stats().recoveryCause).toBe("overrun");
      continue;
    }
    one.app.frame(0);
    let total = count;
    if (count > 16) {
      expect(one.view.state()).toEqual({ value: count * 2, private: 10 });
      expect(one.view.stats().replayedSteps).toBe(8);
      if (count === 17) {
        one.view.submit(intent, 2);
        expect(one.view.state()).toEqual({ value: 34, private: 10 });
        total++;
      }
      for (let frame = 0; frame < 3 && one.view.stats().replayRemaining; frame++) {
        one.app.frame(0);
        expect(one.view.stats().replayedSteps).toBeLessThanOrEqual(8);
      }
    } else expect(one.view.stats().replayedSteps).toBe(count);
    expect(one.view.state()).toEqual({ value: total * 2, private: 99 });
    expect(cues).toBe(total);
    expect(one.sent.filter((packet) => packet[0] === 5)).toHaveLength(total);
  }
});

test("a zero-step preview retains the successful view, emits once and resolves only the originating action", () => {
  const r = room();
  r.load();
  const { view, session, sent } = r.one;
  const heard: string[] = [],
    resolved: string[] = [];
  view.onCue((c) => heard.push(c));
  view.onResult((cue, status) => resolved.push(cue + "/" + status));
  session.onMessage(Result, (_, __, id) => view.resolveCue(id, "pulse", "accepted"));
  view.presented(83.5);
  const before = sent.length;
  expect(view.preview(intent)?.value).toBe(2);
  expect(view.preview(intent)?.value).toBe(2);
  expect(view.state()?.value).toBe(0);
  expect(sent).toHaveLength(before);
  view.presented(90);
  const first = view.submit(intent);
  expect(first).toMatchObject({ viewTick: 83, viewFraction: 128, inputSeq: 1 });
  r.pump(2);
  expect(heard).toEqual(["pulse"]);
  expect(resolved).toEqual(["pulse/accepted"]);
  view.preview(intent);
  view.cancelPreview();
  expect(resolved.at(-1)).toBe("pulse/cancelled");
  expect(view.submit(intent).viewTick).toBe(90);
  expect(heard).toHaveLength(3);
  r.pump(2);
  expect(resolved.at(-1)).toBe("pulse/accepted");
});

test("remote motion interpolates a bracket and caps extrapolation to 100 ms after confirmed motion", () => {
  const r = room();
  r.load();
  r.hostApp.world.setField(r.b.eid, Marker, "x", 0.87);
  r.one.view.submit(intent, 0);
  r.pump(2);
  expect(r.one.view.sampleRemote(2, 1)?.center.x).toBeCloseTo(-0.13);
  expect(r.one.view.sampleRemote(2, 5)?.center.x).toBeCloseTo(0.92);
  expect(r.one.view.sampleRemote(2, 100)?.center.x).toBeCloseTo(0.97);
  expect(r.one.view.sampleRemote(1, 2)).toBeUndefined();
  r.host.jump(r.b.eid);
  r.pump(2);
  expect(r.one.view.sampleRemote(2, 3)).toBeUndefined();
  expect(r.one.view.sampleRemote(2, 9)?.center.x).toBeCloseTo(0.87);
});

test("a history hole or three rebases without progress cancels the staged suffix", () => {
  const history = new PredictionHistory(options.model(), 1 / 60);
  history.reset({ value: 0, private: 10 });
  const silent = () => {};
  expect(history.predict(commandRecord(layout, intent, 1, 2, 0), silent)).toBe("gap");
  for (let seq = 1; seq <= 24; seq++)
    history.predict(commandRecord(layout, intent, 1, seq, 0), silent);
  const checkpoint = {
    controlGen: 1,
    ackInputSeq: 0,
    actorId: 1,
    queuedTicks: 0,
    skippedMask: 0,
    correction: "normal",
    eventWatermark: 0,
  } as const;
  for (let tick = 1; tick <= 4; tick++) {
    expect(history.reconcile({ ...checkpoint, tick, state: { value: 100, private: tick } })).toBe(
      tick === 4 ? "stalled" : undefined,
    );
    expect(history.state?.value).toBe(48);
    expect(history.replayed).toBe(8);
  }
});

test("unresolved actions expire under pressure and silence, independently of the event watermark", () => {
  const r = room();
  r.load();
  const expired: number[] = [];
  const { view } = r.one;
  view.onResult((_, status, frame) => {
    if (status === "expired") expired.push(frame.inputSeq);
  });
  for (let i = 0; i < 130; i++) {
    view.submit(intent, 0);
    view.submit(intent, 0);
    r.pump(2);
  }
  expect(expired).toEqual([1, 2, 3, 4]);
  r.net.advance(3000);
  r.one.app.frame(0);
  expect(expired).toHaveLength(260);
  expect(r.one.events.at(-1)?.eventSeq).toBe(259 * 3);
});

test("cancelling a preview leaves older and reused command numbers eligible for confirmation", () => {
  const r = room();
  r.load();
  const { view, session } = r.one;
  const resolved: string[] = [];
  const heard: number[] = [];
  view.onCue((_, frame) => heard.push(frame.inputSeq));
  view.onResult((_, status, frame) => resolved.push(status + frame.inputSeq));
  session.onMessage(Result, (_, __, id) => view.resolveCue(id, "pulse", "accepted"));
  view.submit({ axis: 0, pulse: false });
  view.preview(intent);
  view.cancelPreview();
  view.submit({ axis: 0, pulse: false });
  for (const inputSeq of [1, 2])
    r.host.send(Result, { kind: 1, value: 1 }, 1, { actorId: 1, controlGen: 1, inputSeq });
  r.pump();
  expect(resolved).toEqual(["cancelled2", "accepted1", "accepted2"]);
  expect(heard).toEqual([2, 1, 2]);
});

test("a substituted action cancels only its own cue and preserves an earlier delayed result", () => {
  const r = room(0, definePredictedWorld({ ...options, snapshotRate: 60 }));
  r.load();
  const { view, session } = r.one;
  const resolved: string[] = [];
  view.onResult((_, status, frame) => resolved.push(status + frame.inputSeq));
  session.onMessage(Result, (_, __, id) => view.resolveCue(id, "pulse", "accepted"));
  view.submit({ axis: 0, pulse: false });
  r.pump(2);
  // The host consumes slot two before the client's second command arrives.
  r.hostApp.frame(1 / 60);
  view.submit(intent);
  r.net.advance(0);
  r.one.app.frame(0);
  expect(view.checkpoint()).toMatchObject({ ackInputSeq: 2, skippedMask: 1 });
  for (const inputSeq of [1, 2])
    r.host.send(Result, { kind: 1, value: 1 }, 1, { actorId: 1, controlGen: 1, inputSeq });
  r.pump();
  expect(resolved).toEqual(["cancelled2", "accepted1"]);
});

test("a fresh missed cue plays once and an old or rejected result only settles", () => {
  const r = room();
  r.load();
  const { view, session } = r.one;
  const heard: number[] = [];
  const resolved: string[] = [];
  view.onCue((_, frame) => heard.push(frame.inputSeq));
  view.onResult((_, status, frame) => resolved.push(status + frame.inputSeq));
  session.onMessage(Result, ({ value }, _, id) => {
    view.resolveCue(id, "pulse", value ? "accepted" : "rejected");
    view.resolveCue(id, "pulse", "accepted");
  });
  for (let seq = 1; seq <= 3; seq++) {
    view.submit({ axis: 0, pulse: false }, 0);
    r.host.send(Result, { kind: 1, value: seq === 2 ? 0 : 1 }, 1, {
      actorId: 1,
      controlGen: 1,
      inputSeq: seq,
    });
    if (seq === 3) r.net.advance(200);
    r.pump();
  }
  expect(heard).toEqual([1]);
  expect(resolved).toEqual(["accepted1", "rejected2", "accepted3"]);
});

test("the first eligible fixed sample consumes a previewed tap after two older steps", () => {
  const r = room();
  const platform = headlessForTests();
  const actions = defineActions({ tap: button({ keys: ["Space"] }) });
  const client = buildTestApp(
    createApp(online)
      .use(headlessRender({ platform }))
      .use(inputPlugin(actions, platform.input))
      .use(profile.plugin),
  );
  const session = joinWorld(client, { transport: r.net.join(), clock: { now: () => r.net.now } });
  const view = profile.bindClient(session);
  const reader = readInput(client, actions);
  const frames: InputFrame<Command>[] = [];
  client.registerStepHook("submit", () => {
    frames.push(view.submit({ axis: 1, pulse: reader.justPressed("tap") }));
  });
  for (let i = 0; i < 10 && !view.firstTick; i++) {
    r.pump();
    client.frame(0);
  }
  expect(view.firstTick).toBeDefined();
  const render = client.get(Render);
  render.onPresented(render.views[0]!, () => view.presented(83.5));
  client.frame(0);
  render.resize(0, 0, 1);
  render.onPresented(render.views[0]!, () => view.presented(83.75));
  platform.input.emit({ type: "keydown", code: "Space" });
  platform.input.emit({ type: "keyup", code: "Space" });
  client.frame(0);
  const heard: string[] = [];
  let preview: InputFrame<Command> | undefined;
  const settled: number[] = [];
  view.onCue((cue, frame) => {
    preview = frame;
    heard.push(cue);
  });
  view.onResult((_, status, frame, __, original) => {
    if (status === "accepted" && original === preview) settled.push(frame.inputSeq);
  });
  session.onMessage(Result, (_, __, id) => view.resolveCue(id, "pulse", "accepted"));
  view.preview({ axis: 1, pulse: client.get(LiveInput).preview(actions, 0).justPressed("tap") });
  expect(render.lastFramePresents).toBe(0);
  render.resize(800, 600, 1);
  render.onPresented(render.views[0]!, () => view.presented(84));
  client.frame(0);
  expect(render.lastFramePresents).toBe(1);
  client.frame(3 / 60);
  expect(frames.map((f) => f.command.pulse)).toEqual([false, false, true]);
  expect(frames[2]).toMatchObject({ viewTick: 83, viewFraction: 128 });
  expect(heard).toEqual(["pulse"]);
  expect(preview?.inputSeq).toBe(1);
  r.pump(4);
  client.frame(0);
  expect(settled).toEqual([3]);
  expect(heard).toEqual(["pulse"]);
  expect(client.frame(5).steps).toBe(0);
  expect(view.firstTick).toBeUndefined();
  expect(view.stats().offsetMs).toBeUndefined();
});

test("a seek and an unacknowledged 33rd step recover outside the simulation", () => {
  for (const seek of [false, true]) {
    const r = room();
    r.load();
    const { view, app } = r.one;
    let submitted = 0;
    app.registerStepHook("sample", () => {
      if (view.firstTick === undefined) return;
      view.submit(intent);
      submitted++;
    });
    const frames = seek ? 1 : 32;
    for (let i = 0; i < frames; i++) app.frame(1 / 60);
    if (seek) app.notifyTimelineSeek(-1);
    app.frame(1 / 60);
    expect(submitted).toBe(frames);
    expect(view.firstTick).toBeUndefined();
    if (!seek) expect(view.stats().recoveryCause).toBe("overrun");
  }
});

test("two input rates maintain ordered playback across jitter and reliable packet loss", () => {
  for (const latency of [25, 50]) {
    const r = room(1);
    r.net.conditions = { ...r.net.conditions, latency, jitter: 20, loss: 0.01 };
    const peers = [r.one, r.two];
    for (const peer of peers)
      peer.app.registerStepHook("command", () => {
        if (peer.view.firstTick !== undefined) peer.view.submit({ axis: 1, pulse: false });
      });
    const last = [0, 0];
    const frozen = [0, 0];
    const visible = [0, 0];
    const priorGen = [0, 0];
    let substituted = 0,
      consumed = 0;
    for (let frame = 1; frame <= 1440; frame++) {
      r.net.advance(1000 / 120);
      if (frame % 2 === 0) {
        r.hostApp.world.setField(r.b.eid, Marker, "x", frame / 120);
        r.hostApp.world.setField(r.others[0]!.eid, Marker, "x", frame / 120);
        r.hostApp.frame(1 / 60);
      }
      for (const [i, peer] of peers.entries()) {
        if (i === 0 && frame % 4) continue;
        peer.app.frame(i ? 1 / 120 : 1 / 30);
        if (frame < 240 || !peer.view.firstTick) continue;
        const gen = peer.view.checkpoint()!.controlGen;
        const remote = peer.view.sampleRemote(i ? 3 : 2);
        if (remote && priorGen[i] === gen) {
          visible[i] = visible[i]! + 1;
          if (remote.center.x === last[i]) frozen[i] = frozen[i]! + 1;
        }
        priorGen[i] = gen;
        last[i] = remote?.center.x ?? 0;
      }
    }
    for (const entry of r.trace) {
      if (entry.tick < 120 || entry.input.kind === "inactive") continue;
      consumed++;
      if (entry.input.kind === "substitute") substituted++;
    }
    expect(consumed).toBeGreaterThan(1000);
    expect(substituted / consumed).toBeLessThan(0.05);
    for (const [i, peer] of peers.entries()) {
      expect(peer.session.status).toBe("playing");
      expect(visible[i]).toBeGreaterThan(i ? 1000 : 250);
      expect(frozen[i]! / visible[i]!).toBeLessThan(0.03);
    }
  }
});

test("pressure coalesces one seat, prioritizes outcomes, and requires a fresh baseline after drain", () => {
  const r = room();
  r.load();
  let backlog = 16385;
  r.transport.waitingBytes = (peer) => (peer === 1 ? backlog : 0);
  const before = r.one.view.checkpoint()!;
  r.outgoing.length = 0;
  r.host.send(Change, { amount: 7 }, 1, empty);
  r.a.state.private = 25;
  r.pump(2);
  expect(r.one.events).toHaveLength(1);
  expect(r.one.view.checkpoint()).toBe(before);
  expect(r.two.view.checkpoint()!.tick).toBeGreaterThan(before.tick);
  backlog = 2049;
  r.a.state.private = 27;
  r.pump(2);
  expect(r.one.view.checkpoint()).toBe(before);
  backlog = 2048;
  r.pump();
  r.load();
  expect(r.one.view.checkpoint()?.state.private).toBe(27);
  expect(r.one.view.checkpoint()!.controlGen).toBeGreaterThan(before.controlGen);
  const snapshots = r.outgoing.filter((frame) => frame[0] === 6);
  expect(snapshots.map((frame) => frame[41]! & 3)).toEqual([3, 0]);
  backlog = 4096;
  r.pump();
  r.net.advance(999);
  r.pump();
  expect(r.one.session.status).toBe("playing");
  r.net.advance(1);
  r.pump();
  expect(r.one.session.status).toBe("lost");
  expect(r.two.session.status).toBe("playing");
});

test("the play watchdog signals at 250 ms, expires at 1500 ms and ignores a waiting room", () => {
  const r = room();
  r.load();
  r.net.advance(249);
  expect(r.one.view.stats().blocked).toBe(false);
  r.net.advance(1);
  expect(r.one.view.stats().blocked).toBe(true);
  r.net.advance(1249);
  r.one.app.frame(0);
  expect(r.one.session.status).toBe("playing");
  r.net.advance(1);
  r.one.app.frame(0);
  expect(r.one.session.status).toBe("lost");
  expect(r.one.view.firstTick).toBeUndefined();
  const waiting = room(0, profile, () => false);
  waiting.load();
  waiting.net.advance(1500);
  waiting.one.app.frame(0);
  expect(waiting.one.session.status).toBe("playing");
  expect(waiting.one.view.stats().blocked).toBe(false);
});

test("the oldest declined write limits far work after 50 ms and pauses deltas after 150 ms", () => {
  const r = room(1);
  r.load();
  const extra = r.others[0]!;
  r.distant(extra.eid);
  r.hostApp.world.setField(extra.eid, Marker, "x", 12);
  r.decline(true);
  r.pump(2);
  r.net.advance(50);
  r.pump();
  const full = r.outgoing.at(-1)!;
  r.net.advance(1);
  r.pump();
  expect(r.outgoing.at(-1)!.length).toBeLessThan(full.length);
  r.net.advance(99);
  r.pump();
  const count = r.outgoing.length;
  r.net.advance(1);
  r.pump();
  expect(r.outgoing.length).toBe(count);
  r.decline(false);
  r.pump();
  r.load();
  expect(r.one.view.checkpoint()!.controlGen).toBeGreaterThan(1);
});

test("one-way and two-way ordered stalls block feedback and admit no stale control after recovery", () => {
  for (const symmetric of [false, true]) {
    const r = room();
    r.load();
    const prior = r.one.view.checkpoint()!;
    const original = r.transport.send;
    r.transport.send = (peer, bytes, reliable) => {
      const previous = r.net.conditions;
      if (peer === 1) r.net.conditions = { ...previous, latency: 1600 };
      const result = original(peer, bytes, reliable);
      r.net.conditions = previous;
      return result;
    };
    if (symmetric) r.net.conditions = { ...r.net.conditions, latency: 1600 };
    r.one.view.submit(intent);
    r.pump(2);
    r.net.advance(250);
    r.one.app.frame(0);
    expect(r.one.view.stats().blocked).toBe(true);
    r.net.advance(1250);
    r.one.app.frame(0);
    expect(r.one.session.status).toBe("lost");
    r.net.conditions = { ...r.net.conditions, latency: 0 };
    r.transport.send = original;
    r.one.session.reconnect(r.net.join());
    r.load();
    const fresh = r.one.view.checkpoint()!;
    expect(fresh.controlGen).toBeGreaterThan(prior.controlGen);
    r.net.advance(200);
    r.one.app.frame(0);
    expect(r.one.view.checkpoint()).toEqual(fresh);
    expect(r.one.view.submit(intent).inputSeq).toBe(1);
  }
});

test("a cut during baseline assembly discards the incomplete generation and all queued outcomes", () => {
  const r = room(170);
  r.load();
  const old = r.one.view.checkpoint();
  r.a.state.private = 56;
  r.one.view.resync(5);
  r.pump();
  r.host.send(Change, { amount: 17 }, 1, empty);
  r.one.end.close();
  r.pump();
  expect(r.one.session.status).toBe("lost");
  expect(r.one.view.checkpoint()).toBe(old);
  expect(r.one.events).toHaveLength(0);
  r.one.session.reconnect(r.net.join());
  r.load();
  expect(r.one.view.checkpoint()?.state.private).toBe(56);
  expect(r.one.events).toHaveLength(0);
});

test("reliable outcome capacity is exact at 16 KiB independent of item count", () => {
  const chunk = defineNetMessage("ExactChunk", { bytes: fixedArray(u8(), 1003) });
  const r = room(0, definePredictedWorld({ ...options, events: [Result, Change, chunk] }));
  r.load();
  for (let i = 0; i < 16; i++) r.host.send(chunk, { bytes: Array<number>(1003).fill(1) }, 1, empty);
  expect(r.host.players).toHaveLength(3);
  r.host.send(Change, { amount: 1 }, 1, empty);
  r.net.advance(0);
  expect(r.one.session.status).toBe("lost");
  expect(r.two.session.status).toBe("playing");
});

for (const delay of [250, 1500])
  test("delayed start resets the play watchdog after " + delay + " ms", () => {
    const r = room();
    r.pump();
    expect(r.one.view.checkpoint()).toBeDefined();
    expect(r.one.view.firstTick).toBeUndefined();
    // Keep the same-frame delta from refreshing the state clock after start.
    r.decline(true);
    r.net.advance(delay);
    r.pump();
    expect(r.one.session.status).toBe("playing");
    expect(r.one.view.firstTick).toBeDefined();
    expect(r.one.view.stats()).toMatchObject({ blocked: false, stateAgeMs: 0 });
  });
