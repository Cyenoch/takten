import { describe, expect, test } from "bun:test";
import {
  EcsError,
  SnapshotBuffer,
  SnapshotRing,
  createSchedule,
  createWorld,
  defineComponent,
  defineEvent,
  defineRawResource,
  defineRelation,
  defineRuntimeResource,
  f32,
  f64,
  fixedArray,
  inspectSnapshot,
  u8,
  xxHash32Words,
  type EntityId,
  type World,
} from "../src/index";
import { roomFor } from "../src/arena";

const Body = defineComponent("Body", { x: f64(0), hp: u8(1), path: fixedArray(f32(0), 3) });
const Burn = defineComponent("Burn", { left: u8(3) }, { storage: "sparse", capacity: 24 });
const ChildOf = defineRelation("ChildOf", { exclusive: true, onDeleteTarget: "cascade" });
const Knows = defineRelation("Knows", { exclusive: false, capacity: 48 });
const Image = defineRawResource("Image", 1000, { resizable: true });
const Notes = defineRawResource("Notes", 64, { resizable: true });

/** Takes more than 128 KB, up to which a snapshot contains all rows of all entities. */
const Wide = defineComponent("Wide", { cells: fixedArray(u8(0), 5000) });

const makeWorld = (maxEntities = 32) =>
  createWorld({
    maxEntities,
    components: [Body, Burn, Wide],
    relations: [ChildOf, Knows],
    resources: [Image, Notes],
  });

function writeImage(world: World, bytes: readonly number[]): void {
  world.resizeRawResource(Image, bytes.length).set(bytes);
}

const imageOf = (world: World) => Array.from(world.readRawResource(Image));

const long = Array.from({ length: 900 }, (_, i) => (i % 255) + 1);

function codeOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof EcsError) return error.code;
    throw error;
  }
  return "none";
}

describe("Resizable raw resources", () => {
  test("a broken ownership swap faults the installed history and releases outstanding candidates", () => {
    const w = makeWorld();
    const snapshot = w.snapshot();
    const log: string[] = [];
    const stop = w.prepareRawRestore(Image, () => ({
      publish() {
        throw new Error("swap failed");
      },
      discard() {
        log.push("discard image");
      },
    }));
    w.prepareRawRestore(Notes, () => ({
      publish() {
        log.push("publish notes");
      },
      discard() {
        log.push("discard notes");
      },
    }));
    expect(() => w.restore(snapshot)).toThrow("swap failed");
    expect(w.restoreCount).toBe(1);
    expect(w.restoreStatus).toBe("faulted");
    expect(log).toEqual(["discard notes"]);
    stop();
    w.restore(snapshot);
    expect(log).toEqual(["discard notes", "publish notes"]);
  });

  test("an adopted image drives the same 120 steps and ordered events after either restore", () => {
    const Signal = defineEvent("Signal", () => ({ value: 0 }));
    const Seed = defineRawResource("Seed", 1);
    const world = createWorld({ maxEntities: 4, resources: [Seed, Image], events: [Signal] });
    let seed = 7;
    let state = 9;
    world.rawResource(Seed)[0] = seed;
    world.prepareRawRestore(Seed, (bytes) => ({
      publish() {
        seed = bytes[0]!;
      },
      discard() {},
    }));
    world.prepareRawRestore(Image, (bytes, tick) => {
      if (bytes[0] !== tick) throw new Error("wrong boundary");
      const next = bytes[1]!;
      return {
        publish() {
          state = next;
        },
        discard() {},
      };
    });
    const ring = new SnapshotRing(world, 2);
    const advance = () => {
      const events: number[] = [];
      for (let i = 0; i < 2; i++) {
        state = (state * 17 + seed) & 255;
        world.events.emit(Signal, (event) => {
          event.value = state;
        });
      }
      world.events.drain(Signal, (event) => events.push(event.value));
      writeImage(world, [world.advanceTick(), state]);
      return { hash: world.stateHash(), events };
    };
    advance();
    ring.capture(world);
    const checkpoint = world.snapshot();
    const expected = Array.from({ length: 120 }, advance);
    for (const restore of [() => world.restore(checkpoint), () => ring.restore(world, 1)]) {
      seed = 0;
      restore();
      expect(Array.from({ length: 120 }, advance)).toEqual(expected);
    }
  });

  test("direct and ring preflight rejection preserve pending work, history and live owners", () => {
    const Ping = defineEvent("Ping", () => ({ n: 0 }));
    const log: string[] = [];
    const Hooks = defineRuntimeResource("Hooks", {
      create: () => ({}),
      onRestore: () => log.push("notified"),
    });
    const world = createWorld({
      maxEntities: 4,
      components: [Body],
      resources: [Image, Notes, Hooks],
      events: [Ping],
    });
    const ring = new SnapshotRing(world, 2);
    writeImage(world, [1, 2, 3]);
    world.resizeRawResource(Notes, 4).fill(17);
    ring.capture(world);
    world.advanceTick();
    writeImage(world, [9]);
    ring.capture(world);
    const damaged = ring.getBuffer(0)!;
    damaged[damaged.length - 1] = 255;
    const pending = world.commands.spawn();
    world.commands.add(pending, Body, { x: 7 });
    world.events.emit(Ping, (event) => {
      event.n = 42;
    });
    const before = world.arenaBytes.slice();
    world.prepareRawRestore(Image, (bytes) => {
      expect(Array.from(bytes)).toEqual([1, 2, 3]);
      expect(() => world.restore(damaged)).toThrow(/reenter/);
      return { publish: () => log.push("published"), discard: () => log.push("discarded") };
    });
    world.prepareRawRestore(Notes, (bytes, tick) => {
      if (tick === 0 && bytes[3] === 255) throw new Error("bad marker");
      throw new Error("unexpected candidate");
    });
    for (const restore of [() => world.restore(damaged), () => ring.restore(world, 0)]) {
      expect(restore).toThrow(/SNAPSHOT_CORRUPT.*Notes.*tick 0.*bad marker/);
      expect(world.arenaBytes).toEqual(before);
      expect(world.restoreCount).toBe(0);
      expect(world.restoreStatus).toBe("ready");
      expect([ring.count, ring.latestTick]).toEqual([2, 1]);
    }
    expect(log).toEqual(["discarded", "discarded"]);
    world.flush();
    expect(world.get(pending, Body).x).toBe(7);
    const received: number[] = [];
    world.events.drain(Ping, (event) => received.push(event.n));
    expect(received).toEqual([42]);
  });

  test("same-tick publication precedes the first observer, and recovery must succeed before stepping", () => {
    for (const recover of [true, false]) {
      const seen: number[] = [];
      let live = 8;
      const Cache = defineRuntimeResource("Cache", {
        create: () => ({}),
        onRestore: () => seen.push(live),
      });
      const world = createWorld({ maxEntities: 4, components: [Body], resources: [Image, Cache] });
      const ring = new SnapshotRing(world, 2);
      writeImage(world, [3]);
      ring.capture(world);
      writeImage(world, [8]);
      world.prepareRawRestore(Image, (bytes) => {
        const decoded = bytes[0]!;
        if (!decoded) throw new Error("invalid image");
        return {
          publish: () => {
            live = decoded;
          },
          discard: () => {},
        };
      });
      world.observe(Body, {
        onAdd: () => () => {
          seen.push(live, world.readRawResource(Image)[0]!, world.restoreCount);
          throw new Error("observer failed");
        },
      });
      world.add(world.spawn(), Body);
      const good = world.snapshot();
      const schedule = createSchedule(world)
        .addPhase("step")
        .addSystem("step", "advance", (w) => w.advanceTick());
      expect(() => ring.restoreLatest(world)).toThrow("observer failed");
      expect(seen).toEqual([3, 3, 1, 3]);
      expect(world.restoreStatus).toBe("faulted");
      expect(() => world.snapshot()).toThrow(/faulted/);
      expect(() => new SnapshotBuffer().capture(world)).toThrow(/faulted/);
      expect(() => ring.capture(world)).toThrow(/faulted/);
      expect(() => schedule.run(1 / 60)).toThrow(/faulted/);
      expect(world.tick).toBe(0);
      if (recover) {
        world.restore(good);
        expect(world.restoreStatus).toBe("ready");
        expect(live).toBe(8);
        schedule.run(1 / 60);
        expect(world.tick).toBe(1);
      } else {
        const bad = good.slice();
        bad[bad.length - 4] = 0;
        expect(() => world.restore(bad)).toThrow(/invalid image/);
        expect(world.restoreStatus).toBe("terminated");
        expect(() => world.snapshot()).toThrow(/terminated/);
        expect(() => ring.capture(world)).toThrow(/terminated/);
        expect(() => world.restore(good)).toThrow(/terminated/);
        expect(() => schedule.run(1 / 60)).toThrow(/terminated/);
      }
    }
  });

  test("restore prepares only used bytes after variable tables and publishes at the new generation", () => {
    const world = makeWorld();
    const source = makeWorld();
    const seen: [number, number[]][] = [];
    const stop = world.prepareRawRestore(Notes, (bytes) => {
      const decoded = Array.from(bytes);
      return {
        publish: () => seen.push([world.restoreCount, decoded]),
        discard: () => {
          throw new Error("unexpected rejection");
        },
      };
    });
    for (const count of [0, 3, 32]) {
      for (let i = source.aliveCount; i < count; i++) source.add(source.spawn(), Wide);
      writeImage(source, long.slice(0, count + 1));
      source.resizeRawResource(Notes, count * 2).fill(count);
      world.restore(source.snapshot());
      expect(seen.at(-1)).toEqual([seen.length, Array.from(source.readRawResource(Notes))]);
      expect(world.snapshot()).toEqual(source.snapshot());
    }
    stop();
    world.restore(source.snapshot());
    expect(seen).toHaveLength(3);
  });

  test("shrinking keeps the first bytes, and growing again adds zeros", () => {
    const world = makeWorld();
    expect(imageOf(world)).toEqual([]);
    writeImage(world, long);
    const old = world.rawResource(Image);

    world.resizeRawResource(Image, 3);
    expect(imageOf(world)).toEqual([1, 2, 3]);
    // Somebody kept the view from before, and writes past the end.
    old[4] = 99;
    expect(Array.from(world.resizeRawResource(Image, 6))).toEqual([1, 2, 3, 0, 0, 0]);
  });

  test("a length that it cannot have is refused, and nothing changes", () => {
    const world = makeWorld();
    writeImage(world, long);
    const hash = world.stateHash();
    for (const length of [1001, -1, 2.5, Number.NaN]) {
      expect(codeOf(() => world.resizeRawResource(Image, length))).toBe("CAPACITY_EXCEEDED");
    }
    expect(world.stateHash()).toBe(hash);
    expect(imageOf(world)).toEqual(long);
  });
});

describe("Snapshots of what is in use", () => {
  test("equal states have equal bytes and hashes, whatever was in the unused room before", () => {
    const fresh = makeWorld();
    writeImage(fresh, [1, 2, 3]);

    const wasLonger = makeWorld();
    writeImage(wasLonger, long);
    const old = wasLonger.rawResource(Image);
    writeImage(wasLonger, [1, 2, 3]);
    old.fill(99, 3);

    const restored = makeWorld();
    writeImage(restored, [9, 9, 9, 9, 9, 9, 9]);
    const short = restored.snapshot();
    writeImage(restored, long);
    restored.restore(short);
    writeImage(restored, [1, 2, 3]);

    for (const world of [wasLonger, restored]) {
      expect(world.stateHash()).toBe(fresh.stateHash());
      expect(world.snapshot()).toEqual(fresh.snapshot());
    }

    // The length is part of the state too.
    writeImage(restored, [1, 2, 3, 0]);
    expect(restored.stateHash()).not.toBe(fresh.stateHash());
  });

  test("a short state restored over a long one leaves nothing of it", () => {
    const source = makeWorld();
    writeImage(source, [1, 2, 3]);
    source.add(source.spawn(), Body, { x: 5 });
    const snapshot = source.snapshot();

    const used = makeWorld();
    const parent = used.spawn();
    for (let i = 0; i < 24; i++) {
      const entity = used.spawn();
      used.add(entity, Body, { x: i, hp: 200, path: [1, 2, 3] });
      used.add(entity, Burn, { left: 9 });
      used.add(entity, Wide, { cells: long });
      used.relate(entity, ChildOf, parent);
      used.relate(entity, Knows, parent);
    }
    writeImage(used, long);
    used.resizeRawResource(Notes, 64).fill(7);

    for (const world of [used, makeWorld()]) {
      world.restore(snapshot);
      expect(imageOf(world)).toEqual([1, 2, 3]);
      expect(world.arenaBytes).toEqual(source.arenaBytes);
      expect(world.stateHash()).toBe(source.stateHash());
    }
  });

  test("a snapshot that is cut, too long, damaged or of another World is refused before anything changes", () => {
    const source = makeWorld();
    writeImage(source, [1, 2, 3, 4, 5, 6, 7, 8]);
    const snapshot = source.snapshot();
    writeImage(source, [1, 2, 3, 4]);
    const shorter = source.snapshot();
    // The length of the image is where the two differ first.
    const lengthAt = snapshot.findIndex((byte, i) => byte !== shorter[i]);
    const withLength = (length: number, room = snapshot.length) => {
      const damaged = new Uint8Array(room);
      damaged.set(snapshot);
      new DataView(damaged.buffer).setUint32(lengthAt, length, true);
      return damaged;
    };

    const world = makeWorld();
    writeImage(world, long);
    const before = world.arenaBytes.slice();
    const refused = [
      new Uint8Array(0),
      snapshot.subarray(0, 64),
      snapshot.subarray(0, snapshot.length - 4),
      withLength(8, snapshot.length + 4),
      withLength(4),
      withLength(12),
      // As long as the length asks for, but that is more than it can have.
      withLength(1004, snapshot.length + 996),
      withLength(0xffffffff),
      makeWorld(33).snapshot(),
    ];
    for (const bytes of refused) {
      expect(codeOf(() => world.restore(bytes))).toBe("SNAPSHOT_MISMATCH");
    }
    expect(world.arenaBytes).toEqual(before);
    expect(world.restoreCount).toBe(0);
    world.restore(withLength(8));
    expect(imageOf(world)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("nothing of a damaged state that was accepted is left after the next restore", () => {
    const world = makeWorld();
    const good = world.snapshot();
    const arena = world.arenaBytes.slice();
    for (let i = 0; i < 20; i++) world.add(world.spawn(), Body, { x: i });
    const damaged = world.snapshot();
    // So many that the snapshot also has the rows of the others, where nothing may be.
    damaged.fill(1, damaged.length - 8);
    world.restore(damaged);
    world.restore(good);
    expect(world.arenaBytes).toEqual(arena);
  });

  test("a target may be larger than the snapshot, but not smaller", () => {
    const world = makeWorld();
    writeImage(world, [1, 2, 3]);
    const target = new Uint8Array(world.arenaByteLength);
    const snapshot = world.snapshot(target);
    expect(snapshot.buffer).toBe(target.buffer);
    expect(snapshot).toEqual(world.snapshot());

    const small = new Uint8Array(world.snapshotByteLength - 1);
    expect(codeOf(() => world.snapshot(small))).toBe("SNAPSHOT_MISMATCH");
    expect(small.every((byte) => byte === 0)).toBe(true);
  });

  test("snapshot and restore reject Arena aliases, ignore tampered TypedArray views, and keep SnapshotBuffer slots private", () => {
    class TamperedUint8Array extends Uint8Array {
      override get buffer(): ArrayBuffer {
        return new ArrayBuffer(0);
      }
      override get byteLength(): number {
        return 0;
      }
      override subarray(): Uint8Array<ArrayBuffer> {
        throw new Error("overridden subarray must not run");
      }
    }

    const source = makeWorld();
    const entity = source.spawn();
    source.add(entity, Body, { x: 5, hp: 7, path: [1, 2, 3] });
    writeImage(source, [10, 20, 30, 40]);
    const hashBefore = source.stateHash();
    const arenaBefore = source.arenaBytes.slice();
    const valid = source.snapshot();

    // Direct, sliced, empty-slice, and shadowed-`.buffer` Arena aliases are all rejected without touching state.
    const slicedAlias = source.arenaBytes.subarray(0, source.snapshotByteLength);
    const emptyAlias = source.arenaBytes.subarray(0, 0);
    const shadowedAlias = source.arenaBytes.subarray(0, source.snapshotByteLength);
    Object.defineProperty(shadowedAlias, "buffer", { value: new ArrayBuffer(valid.byteLength) });
    for (const alias of [source.arenaBytes, slicedAlias, emptyAlias, shadowedAlias]) {
      expect(codeOf(() => source.snapshot(alias))).toBe("INVALID_OPERATION");
      expect(codeOf(() => source.restore(alias))).toBe("INVALID_OPERATION");
    }
    expect(source.stateHash()).toBe(hashBefore);
    expect(source.arenaBytes).toEqual(arenaBefore);
    expect(source.restoreCount).toBe(0);

    // Subclass overriding `.buffer`, `.byteLength`, and `.subarray()` still captures and restores via intrinsic slots.
    const subclassDst = new TamperedUint8Array(source.arenaByteLength);
    const captured = source.snapshot(subclassDst);
    expect(captured).toEqual(valid);

    const subclassSrc = new TamperedUint8Array(valid.byteLength);
    subclassSrc.set(valid);
    const dest = makeWorld();
    dest.restore(subclassSrc);
    expect(dest.stateHash()).toBe(hashBefore);
    expect(imageOf(dest)).toEqual([10, 20, 30, 40]);

    // Shadowing properties on `SnapshotBuffer.bytes` (before or after capture) must not corrupt
    // that buffer's private slot or any other `SnapshotBuffer`.
    const bufA = new SnapshotBuffer();
    const bufB = new SnapshotBuffer();
    const initialBytes = bufA.bytes;
    Object.defineProperty(initialBytes, "byteLength", { value: 1 << 20 });
    Object.defineProperty(initialBytes, "set", {
      value: () => {
        throw new Error("shadowed set must not run");
      },
    });
    Object.defineProperty(initialBytes, "subarray", {
      value: () => new Uint8Array(0),
    });

    const capturedB = bufB.capture(source);
    expect(capturedB.byteLength).toBe(valid.byteLength);
    expect(capturedB).toEqual(valid);

    const capturedA = bufA.capture(source);
    expect(capturedA.byteLength).toBe(valid.byteLength);
    expect(capturedA).toEqual(valid);

    const exposedA = bufA.bytes;
    Object.defineProperty(exposedA, "byteLength", { value: 0 });
    Object.defineProperty(exposedA, "set", {
      value: () => {
        throw new Error("shadowed set must not run");
      },
    });
    Object.defineProperty(exposedA, "subarray", {
      value: () => new Uint8Array(0),
    });
    expect(bufA.bytes).toEqual(valid);
    writeImage(source, [40, 30, 20, 10]);
    const recapturedA = bufA.capture(source);
    expect(recapturedA).toEqual(source.snapshot());
  });

  test("transferring an uncaptured SnapshotBuffer's bytes does not break other empty SnapshotBuffers", () => {
    const world = makeWorld();
    const transferred = new SnapshotBuffer().bytes.buffer as ArrayBuffer;
    structuredClone(transferred, { transfer: [transferred] });

    const other = new SnapshotBuffer();
    expect(codeOf(() => world.restore(other.bytes))).toBe("SNAPSHOT_MISMATCH");

    other.capture(world);
    world.restore(other.bytes);
    expect(world.restoreCount).toBe(1);
  });

  test("a snapshot whose memory was transferred away restores as SNAPSHOT_MISMATCH", () => {
    const world = makeWorld();
    writeImage(world, [1, 2, 3, 4]);
    const buffer = new SnapshotBuffer();
    const ring = new SnapshotRing(world, 4);
    const captured = buffer.capture(world);
    const { tick } = ring.capture(world);
    structuredClone(captured.buffer, { transfer: [captured.buffer as ArrayBuffer] });
    const fromRing = ring.getBuffer(tick) as Uint8Array;
    structuredClone(fromRing.buffer, { transfer: [fromRing.buffer as ArrayBuffer] });
    const before = world.arenaBytes.slice();

    expect(codeOf(() => world.restore(buffer.bytes))).toBe("SNAPSHOT_MISMATCH");
    expect(codeOf(() => world.restore(ring.getBuffer(tick) as Uint8Array))).toBe(
      "SNAPSHOT_MISMATCH",
    );
    expect(world.arenaBytes).toEqual(before);
  });

  test("detached ArrayBuffer inputs are rejected as SNAPSHOT_MISMATCH and layout errors mention format version", () => {
    const world = makeWorld();
    writeImage(world, [1, 2, 3, 4]);
    const before = world.arenaBytes.slice();

    const detachedSnap = world.snapshot();
    const snapBuf = detachedSnap.buffer as ArrayBuffer;
    structuredClone(snapBuf, { transfer: [snapBuf] });
    expect(codeOf(() => world.restore(detachedSnap))).toBe("SNAPSHOT_MISMATCH");

    const detachedTarget = new Uint8Array(world.arenaByteLength);
    const targetBuf = detachedTarget.buffer as ArrayBuffer;
    structuredClone(targetBuf, { transfer: [targetBuf] });
    expect(codeOf(() => world.snapshot(detachedTarget))).toBe("SNAPSHOT_MISMATCH");

    expect(world.arenaBytes).toEqual(before);
    expect(world.restoreCount).toBe(0);

    const other = makeWorld(33).snapshot();
    let mismatchMessage = "";
    try {
      world.restore(other);
    } catch (error) {
      if (error instanceof EcsError) mismatchMessage = error.message;
      else throw error;
    }
    expect(mismatchMessage).toMatch(/format version/i);
  });

  test("room for a snapshot near the largest Arena is capped at the Arena, without int32 wrap", () => {
    // Through a World this would copy almost 2 GiB; an eighth more than this length passes 2^31.
    const arenaByteLength = 0x73010000;
    expect(roomFor(0x73000000, arenaByteLength).byteLength).toBe(arenaByteLength);
  });

  test("restore with a valid packed prefix but damaged trailing table leaves the Arena untouched", () => {
    const source = makeWorld();
    source.add(source.spawn(), Body, { x: 7 });
    writeImage(source, [1, 2, 3, 4, 5, 6, 7, 8]);
    const snapshot = source.snapshot();
    source.resizeRawResource(Notes, 4).set([9, 8, 7, 6]);
    const withNotes = source.snapshot();
    const notesLenAt = withNotes.findIndex((byte, i) => byte !== snapshot[i] && i < 256);
    const damaged = withNotes.slice();
    new DataView(damaged.buffer).setUint32(notesLenAt, 65, true);

    const world = makeWorld();
    world.add(world.spawn(), Body, { x: 99, hp: 55 });
    writeImage(world, long);
    const before = world.arenaBytes.slice();
    expect(codeOf(() => world.restore(damaged))).toBe("SNAPSHOT_MISMATCH");
    expect(world.arenaBytes).toEqual(before);
    expect(world.restoreCount).toBe(0);
  });

  test("SharedArrayBuffer-backed views round-trip through snapshot and restore", () => {
    const source = makeWorld();
    source.add(source.spawn(), Body, { x: 12.5, hp: 33 });
    writeImage(source, [5, 4, 3, 2, 1]);
    const shared = new Uint8Array(new SharedArrayBuffer(source.arenaByteLength));
    const view = source.snapshot(shared);
    expect(view.buffer).toBe(shared.buffer);

    const dest = makeWorld();
    dest.restore(view);
    expect(dest.stateHash()).toBe(source.stateHash());
    expect(imageOf(dest)).toEqual([5, 4, 3, 2, 1]);
  });

  test("SnapshotBuffer reuses memory and preserves prior snapshot on rejected capture", () => {
    const world = makeWorld();
    const buf = new SnapshotBuffer();
    writeImage(world, [1, 2, 3, 4]);
    const first = buf.capture(world);
    const firstHash = world.stateHash();
    const firstRoom = buf.byteLength;
    const firstBacking = first.buffer;

    // Steady-size capture reuses backing storage without reallocating.
    writeImage(world, [5, 6, 7, 8]);
    const second = buf.capture(world);
    expect(second.buffer).toBe(firstBacking);
    expect(buf.byteLength).toBe(firstRoom);
    const secondHash = world.stateHash();

    // Rejected capture leaves prior snapshot intact.
    writeImage(world, long);
    world.commands.destroy(world.spawn());
    expect(codeOf(() => buf.capture(world))).toBe("INVALID_OPERATION");
    world.restore(buf.bytes);
    expect(world.stateHash()).toBe(secondHash);
    expect(imageOf(world)).toEqual([5, 6, 7, 8]);
    expect(firstHash).not.toBe(secondHash);
  });

  /**
   * The reference is a copy of the whole Arena: every row that is not in use is empty, so a restore has to bring back
   * exactly that.
   */
  test("after random changes every restore gives what a copy of the whole Arena gives", () => {
    let seed = 20261202;
    const random = (below: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % below;
    };
    const worlds = [makeWorld(), makeWorld()];
    const saved: { snapshot: Uint8Array; arena: Uint8Array; hash: number }[] = [];

    const change = (world: World) => {
      const alive: EntityId[] = [];
      for (let slot = 1; slot <= world.maxEntities; slot++) {
        const entity = world.entityAtSlot(slot as ReturnType<World["slotOf"]>);
        if (entity !== 0) alive.push(entity);
      }
      const any = () => alive[random(alive.length)] as EntityId;
      const kind = random(8);
      if (kind === 0 || alive.length === 0) {
        if (alive.length === world.maxEntities) return;
        const entity = world.spawn();
        world.add(entity, Body, { x: random(100), path: [random(9), 0, 1] });
        if (random(2) === 0) world.add(entity, Wide, { cells: long.slice(0, random(900)) });
      } else if (kind === 1) world.destroyImmediate(any());
      else if (kind === 2) {
        const entity = any();
        if (world.has(entity, Burn)) world.remove(entity, Burn);
        else if (world.stats().componentCounts["Burn"] !== 24) world.add(entity, Burn, { left: 2 });
      } else if (kind === 3) {
        if ((world.stats().relationCounts["Knows"] ?? 0) < 48) world.relate(any(), Knows, any());
      } else if (kind === 4) world.unrelate(any(), Knows, any());
      else if (kind === 5) world.resizeRawResource(Notes, random(65)).fill(random(256));
      else if (kind === 6) world.resizeRawResource(Image, random(1001));
      else {
        const image = world.rawResource(Image);
        for (let i = random(40); i < image.length; i += 40) image[i] = random(256);
      }
    };

    for (let step = 0; step < 3000; step++) {
      const world = worlds[random(2)] as World;
      // Now and then many at once, so that all tables are seen both nearly empty and nearly full.
      for (let i = random(10) === 0 ? 40 : 1; i > 0; i--) change(world);
      if (random(4) === 0) {
        const snapshot = world.snapshot();
        const hash = world.stateHash();
        expect(xxHash32Words(new Uint32Array(snapshot.slice().buffer))).toBe(hash);
        saved[random(12)] = { snapshot, hash, arena: world.arenaBytes.slice() };
      }
      const state = saved[random(12)];
      if (state && random(4) === 0) {
        world.restore(state.snapshot);
        if (Buffer.compare(world.arenaBytes, state.arena) !== 0) throw new Error(`step ${step}`);
        expect(world.stateHash()).toBe(state.hash);
      }
    }
  });

  test("same seed and steps yield identical entity ids, snapshot bytes and hashes across rollback, freed-slot reuse, relation changes and resource resizes", () => {
    const createSeeded = () =>
      createWorld({
        maxEntities: 32,
        seed: 7777,
        components: [Body, Burn, Wide],
        relations: [ChildOf, Knows],
        resources: [Image, Notes],
      });

    const runStep = (world: World, step: number): EntityId => {
      world.advanceTick();
      const alive: EntityId[] = [];
      for (let slot = 1; slot <= world.maxEntities; slot++) {
        const e = world.entityAtSlot(slot as ReturnType<World["slotOf"]>);
        if (e !== 0) alive.push(e);
      }
      if (alive.length > 6 && step % 2 === 0) {
        world.destroyImmediate(alive[world.rng.nextInt(0, alive.length)] as EntityId);
      }
      const created = world.spawn();
      world.add(created, Body, {
        x: world.rng.nextFloat() * 100,
        hp: world.rng.nextInt(1, 200),
        path: [step, world.rng.nextFloat(), -step],
      });
      if (step % 3 === 0) world.add(created, Burn, { left: (step % 7) + 1 });
      if (step % 5 === 0) world.add(created, Wide, { cells: long.slice(0, (step * 17) % 900) });
      if (alive.length > 0) {
        const target = alive[world.rng.nextInt(0, alive.length)] as EntityId;
        if (world.isAlive(target)) {
          world.relate(created, ChildOf, target);
          world.relate(created, Knows, target);
        }
      }
      if (
        alive.length > 1 &&
        step % 4 === 0 &&
        world.isAlive(alive[0] as EntityId) &&
        world.isAlive(alive[1] as EntityId)
      ) {
        world.unrelate(alive[0] as EntityId, Knows, alive[1] as EntityId);
      }
      const imgLen = world.rng.nextInt(0, 901);
      const img = world.resizeRawResource(Image, imgLen);
      for (let i = 0; i < imgLen; i += 19) img[i] = world.rng.nextInt(0, 256);
      world.resizeRawResource(Notes, world.rng.nextInt(0, 65)).fill(step & 0xff);
      return created;
    };

    const baseline = createSeeded();
    const rolledBack = createSeeded();
    const ring = new SnapshotRing(rolledBack, 16);
    const baselineIds: EntityId[] = [];
    const rolledIds: EntityId[] = [];
    for (let step = 0; step < 30; step++) {
      baselineIds.push(runStep(baseline, step));
      rolledIds.push(runStep(rolledBack, step));
      ring.capture(rolledBack);
    }
    for (let extra = 30; extra < 38; extra++) runStep(rolledBack, extra);
    expect(ring.restore(rolledBack, 20)).toBe(true);
    const replayedIds = rolledIds.slice(0, 20);
    for (let step = 20; step < 30; step++) replayedIds.push(runStep(rolledBack, step));

    expect(replayedIds).toEqual(baselineIds);
    expect(rolledBack.snapshot()).toEqual(baseline.snapshot());
    expect(rolledBack.stateHash()).toBe(baseline.stateHash());
    expect(rolledBack.arenaBytes).toEqual(baseline.arenaBytes);
  });
});

describe("SnapshotRing with a state that changes its size", () => {
  test("every stored state comes back, and in steady play the memory stays the same", () => {
    const world = makeWorld();
    const ring = new SnapshotRing(world, 4);
    expect(ring.byteLength).toBe(0);
    const lengthAt = (tick: number) => [10, 900, 0, 350, 777][tick % 5] as number;
    const play = (ticks: number) => {
      for (let i = 0; i < ticks; i++) {
        const tick = world.advanceTick();
        writeImage(world, long.slice(0, lengthAt(tick)));
        ring.capture(world);
      }
    };
    play(25);
    const steady = ring.byteLength;
    play(40);
    expect(ring.byteLength).toBe(steady);

    for (const tick of [65, 64, 63, 62]) {
      expect(ring.restore(world, tick)).toBe(true);
      expect(imageOf(world)).toEqual(long.slice(0, lengthAt(tick)));
    }
  });

  test.each(["full", "pages"] as const)(
    "a rejected %s capture preserves the slot and statistics",
    (storage) => {
      const world = makeWorld();
      const ring = new SnapshotRing(world, 1, { storage, maxBytes: 1 << 20 });
      writeImage(world, [1, 2, 3]);
      ring.capture(world);
      const before = ring.stats();
      const hash = world.stateHash();

      writeImage(world, long);
      world.commands.destroy(world.spawn());
      expect(codeOf(() => ring.capture(world))).toBe("INVALID_OPERATION");
      expect(ring.stats()).toEqual(before);
      expect(ring.restoreLatest(world)).toBe(true);
      expect(world.stateHash()).toBe(hash);
      expect(imageOf(world)).toEqual([1, 2, 3]);
    },
  );

  test("a slot damaged through getBuffer is refused, and the World and the later snapshots stay", () => {
    // Small enough that a snapshot is one piece from the start of the Arena.
    const makeSmall = () => createWorld({ maxEntities: 4, resources: [Image] });
    const withImage = makeSmall();
    writeImage(withImage, [1]);
    const one = withImage.snapshot();
    const lengthAt = makeSmall()
      .snapshot()
      .findIndex((byte, i) => byte !== one[i]);

    const world = makeSmall();
    const ring = new SnapshotRing(world, 4);
    world.advanceTick();
    ring.capture(world);
    world.advanceTick();
    writeImage(world, [1, 2, 3]);
    ring.capture(world);
    world.advanceTick();
    writeImage(world, []);
    ring.capture(world);

    const slot = ring.getBuffer(1) as Uint8Array;
    new DataView(slot.buffer, slot.byteOffset, slot.byteLength).setUint32(lengthAt, 1001, true);
    const before = world.arenaBytes.slice();
    expect(codeOf(() => ring.restore(world, 1))).toBe("SNAPSHOT_MISMATCH");
    expect(world.arenaBytes).toEqual(before);
    expect(world.restoreCount).toBe(0);
    expect(ring.count).toBe(3);
    expect(ring.latestTick).toBe(3);

    expect(ring.restore(world, 2)).toBe(true);
    expect(imageOf(world)).toEqual([1, 2, 3]);
  });
});

describe("inspectSnapshot", () => {
  test("reconciles partially occupied tables, variable raw resources, and fixed bytes with the complete snapshot image without mutating state", () => {
    const world = makeWorld(64);
    const hashBeforeEmpty = world.stateHash();
    const emptyReport = inspectSnapshot(world);
    const emptySnap = world.snapshot();
    expect(emptyReport.fixedBytes + emptyReport.tables.reduce((s, t) => s + t.bytes, 0)).toBe(
      emptyReport.totalBytes,
    );
    expect(emptyReport.totalBytes).toBe(emptySnap.byteLength);
    expect(world.stateHash()).toBe(hashBeforeEmpty);

    // Populate partially occupied sparse table, multi-relation, dense slots, and variable raw resources.
    const entities: EntityId[] = [];
    for (let i = 0; i < 7; i++) {
      const e = world.spawn();
      entities.push(e);
      world.add(e, Body, { x: i * 2, hp: 5 });
      if (i < 3) world.add(e, Burn, { left: i + 1 });
    }
    world.relate(entities[0]!, Knows, entities[1]!);
    world.relate(entities[1]!, Knows, entities[2]!);
    writeImage(world, [10, 20, 30, 40, 50]);
    world.resizeRawResource(Notes, 13).fill(4);

    const hashBefore = world.stateHash();
    const report = inspectSnapshot(world);
    const snap = world.snapshot();
    const tableSum = report.tables.reduce((s, t) => s + t.bytes, 0);
    expect(report.fixedBytes + tableSum).toBe(report.totalBytes);
    expect(report.totalBytes).toBe(snap.byteLength);
    expect(report.totalBytes).toBe(world.snapshotByteLength);
    expect(world.stateHash()).toBe(hashBefore);

    const burnTable = report.tables.find((t) => t.owner === "component:Burn");
    expect(burnTable).toBeDefined();
    expect(burnTable!.rows).toBe(3);
    expect(burnTable!.capacity).toBe(24);
    expect(burnTable!.rowBytes).toBeGreaterThan(0);

    const knowsTable = report.tables.find((t) => t.owner === "relation:Knows");
    expect(knowsTable).toBeDefined();
    expect(knowsTable!.rows).toBe(2);
    expect(knowsTable!.capacity).toBe(48);

    const imageTable = report.tables.find((t) => t.owner === "resource:Image");
    expect(imageTable).toBeDefined();
    expect(imageTable!.rows).toBe(5);
    expect(imageTable!.rowBytes).toBe(1);
    expect(imageTable!.capacity).toBe(1000);
    expect(imageTable!.bytes).toBe(8); // 5 bytes word-aligned to 8 bytes

    // Shrinking variable raw resource shrinks reported and captured bytes equally.
    world.resizeRawResource(Notes, 0);
    const shrunkReport = inspectSnapshot(world);
    expect(shrunkReport.totalBytes).toBe(world.snapshot().byteLength);
    expect(shrunkReport.tables.find((t) => t.owner === "resource:Notes")?.bytes).toBe(0);
  });

  test("reconciles small folded tables cleanly too", () => {
    const Small = defineComponent("SmallSparse", { v: u8(0) }, { storage: "sparse", capacity: 16 });
    const world = createWorld({ maxEntities: 16, components: [Small], resources: [Notes] });
    const e = world.spawn();
    world.add(e, Small, { v: 7 });
    world.resizeRawResource(Notes, 9).fill(1);
    const report = inspectSnapshot(world);
    const snap = world.snapshot();
    expect(report.fixedBytes + report.tables.reduce((s, t) => s + t.bytes, 0)).toBe(
      report.totalBytes,
    );
    expect(report.totalBytes).toBe(snap.byteLength);
    expect(report.tables.find((t) => t.owner === "component:SmallSparse")?.rows).toBe(1);
    expect(report.tables.find((t) => t.owner === "resource:Notes")?.rows).toBe(9);
  });
});

describe("shared rollback history", () => {
  const options = { storage: "pages", maxBytes: 1 << 20 } as const;

  test("10,000 variable-length captures, replacements, forks and clears agree with full storage", () => {
    const Payload = defineRawResource("Payload", 12_317, { resizable: true });
    const world = createWorld({ maxEntities: 8, resources: [Payload] });
    const full = new SnapshotRing(world, 7);
    const pages = new SnapshotRing(world, 7, options);
    const ticks: number[] = [];
    let seed = 42;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    for (let i = 0; i < 10_000; i++) {
      const op = random(100);
      if (op < 2) {
        full.clear();
        pages.clear();
        ticks.length = 0;
        expect(pages.stats().sharedPages).toBe(0);
      } else if (ticks.length && op < 24) {
        const tick = ticks[random(ticks.length)]!;
        expect(full.restore(world, tick)).toBe(true);
        const expected = world.snapshot();
        expect(pages.restore(world, tick)).toBe(true);
        expect(world.snapshot()).toEqual(expected);
        ticks.length = ticks.lastIndexOf(tick) + 1;
      } else {
        if (op > 43) world.advanceTick();
        const data = world.resizeRawResource(Payload, 8100 + random(4218));
        data[random(data.length)] = random(256);
        expect(pages.capture(world)).toEqual(full.capture(world));
        ticks.push(world.tick);
        if (ticks.length > 7) ticks.shift();
      }
      const stats = pages.stats();
      expect(stats.count).toBe(ticks.length);
      expect(stats.logicalBytes).toBe(full.stats().logicalBytes);
      expect(stats.residentBytes).toBeLessThanOrEqual(stats.peakBytes);
      expect(stats.peakBytes).toBeLessThanOrEqual(options.maxBytes);
      expect(pages.latestTick).toBe(full.latestTick);
      for (const tick of ticks) expect(pages.getBuffer(tick)).toEqual(full.getBuffer(tick));
    }
  });

  test("immutable pages, writable full views, short destinations and raw NaN payloads", () => {
    const world = makeWorld();
    const e = world.spawn();
    world.add(e, Body);
    world.add(e, Wide);
    const field = world.col(Body, "x");
    new DataView(field.buffer).setBigUint64(
      field.byteOffset + 8 * world.slotOf(e),
      0x7ff8000000000042n,
      true,
    );
    const raw = world.snapshot(undefined, { canonicalNaN: false });
    const full = new SnapshotRing(world, 2);
    const pages = new SnapshotRing(world, 2, options);
    for (const ring of [full, pages]) {
      ring.capture(world);
      expect(ring.copyInto(1, raw)).toBeUndefined();
      const short = new Uint8Array(raw.length - 1).fill(7);
      expect(() => ring.copyInto(0, short)).toThrow(String(raw.length));
      expect(short.every((byte) => byte === 7)).toBe(true);
      const out = new Uint8Array(raw.length + 1).fill(7);
      expect(ring.copyInto(0, out)).toBe(raw.length);
      expect(raw).toEqual(out.slice(0, -1));
      expect(out.at(-1)).toBe(7);
      ring.getBuffer(0)!.fill(0);
    }
    expect(full.getBuffer(0)!.every((byte) => !byte)).toBe(true);
    expect(pages.getBuffer(0)).toEqual(raw);
    const canonical = world.snapshot();
    expect(canonical).not.toEqual(raw);
    expect(world.stateHash()).toBe(xxHash32Words(new Uint32Array(canonical.buffer)));
    pages.restoreLatest(world);
    expect(world.snapshot(undefined, { canonicalNaN: false })).toEqual(raw);
    expect(world.snapshot()).toEqual(canonical);
  });

  test("one byte short at wrap keeps the old branch and its shared pages", () => {
    const world = makeWorld();
    const id = world.spawn();
    world.add(id, Wide);
    const first = world.snapshot();
    const fill = (ring: SnapshotRing) => {
      world.restore(first);
      ring.capture(world);
      world.advanceTick();
      ring.capture(world);
      expect(ring.stats().sharedPages).toBeGreaterThan(0);
      world.advanceTick();
    };
    const measured = new SnapshotRing(world, 2, options);
    fill(measured);
    measured.capture(world);
    const required = measured.stats().peakBytes;
    const ring = new SnapshotRing(world, 2, { storage: "pages", maxBytes: required - 1 });
    fill(ring);
    const before = ring.stats();
    expect(() => ring.capture(world)).toThrow(
      `requires ${required} bytes, available ${required - 1}`,
    );
    expect(ring.stats()).toEqual(before);
    expect(ring.latestTick).toBe(1);
    expect(ring.getBuffer(0)).toEqual(first);
    expect(ring.getBuffer(1)).toEqual(measured.getBuffer(1));
    expect(ring.has(2)).toBe(false);
  });

  test.each(["full", "pages"] as const)(
    "a %s restore hides the future, preserves observer captures and faults after publication",
    (storage) => {
      let ring: SnapshotRing;
      let fail = true;
      const Observer = defineRuntimeResource("Observer", {
        create: () => 0,
        onRestore: (_, world) => {
          expect(ring.has(1)).toBe(false);
          if (!fail) return;
          world.advanceTick();
          world.advanceTick();
          ring.capture(world);
          throw new Error("observer failed");
        },
      });
      const world = createWorld({ maxEntities: 8, resources: [Observer] });
      ring = new SnapshotRing(world, 3, { ...options, storage });
      ring.capture(world);
      world.advanceTick();
      ring.capture(world);
      expect(() => ring.restore(world, 0)).toThrow("observer failed");
      expect(ring.latestTick).toBe(2);
      expect(world.restoreStatus).toBe("faulted");
      expect(() => ring.capture(world)).toThrow("faulted");
      fail = false;
      expect(ring.restoreLatest(world)).toBe(true);
      expect(world.tick).toBe(2);
      expect(world.restoreStatus).toBe("ready");
    },
  );
});

test("dense prefixes shrink on removal, restore through unaligned views, and reject foreign layouts", () => {
  const world = makeWorld();
  const id = world.spawn();
  world.add(id, Wide);
  const empty = world.snapshot();
  const last = world.spawn();
  world.add(last, Body, { hp: 99 });
  const live = world.snapshot();
  expect(inspectSnapshot(world).tables.find((t) => t.owner === "component:Body")?.rows).toBe(1);
  world.remove(last, Body);
  const smaller = world.snapshot();
  expect(smaller.length).toBeLessThan(live.length);
  const offset = new Uint8Array(live.length + 1).subarray(1);
  offset.set(live);
  world.restore(offset);
  expect(world.get(last, Body).hp).toBe(99);
  world.restore(empty);
  expect(world.spawn()).toBe(last);
  expect(world.snapshot()).toEqual(smaller);
  const foreign = makeWorld(33);
  const before = world.restoreCount;
  expect(() => world.restore(foreign.snapshot())).toThrow(
    `received ${foreign.layoutHash}, expected ${world.layoutHash}, Arena v4`,
  );
  expect(world.restoreCount).toBe(before);
  expect(world.snapshot()).toEqual(smaller);
});
