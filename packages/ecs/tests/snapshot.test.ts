import { describe, expect, test } from "bun:test";
import {
  EcsError,
  SnapshotBuffer,
  SnapshotRing,
  createWorld,
  defineComponent,
  defineRawResource,
  defineRelation,
  f32,
  f64,
  fixedArray,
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

const imageOf = (world: World) => Array.from(world.rawResource(Image));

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

  test("a capture that the World refuses leaves the state that the slot had", () => {
    const world = makeWorld();
    const ring = new SnapshotRing(world, 1);
    writeImage(world, [1, 2, 3]);
    ring.capture(world);
    const hash = world.stateHash();

    writeImage(world, long);
    world.commands.destroy(world.spawn());
    expect(codeOf(() => ring.capture(world))).toBe("INVALID_OPERATION");
    expect(ring.restoreLatest(world)).toBe(true);
    expect(world.stateHash()).toBe(hash);
    expect(imageOf(world)).toEqual([1, 2, 3]);
  });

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
