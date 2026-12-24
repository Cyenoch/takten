/** A game that uses everything a snapshot has to hold, on the real World and the real netcode. */
import {
  Read,
  With,
  Write,
  defineComponent,
  defineRawResource,
  i32,
  type EntityId,
  type World,
} from "@takten/ecs";
import { createApp, type AnyAppBuilder, type App, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { blockInput, netPlugin, readSeats, writeSeats, type BlockInput } from "@takten/net";
import {
  Collider2D,
  RigidBody2D,
  StaticGround2D,
  Velocity2D,
  addJoint,
  box,
  capsule,
  circle,
  physics2dPlugin,
  polygon,
  type Physics2DDevice,
  type StaticChunks2D,
} from "@takten/physics2d";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

export const SEATS = 2;
export const CHUNK_PX = 512;
/** How near. Farther than the fastest body gets in a step, 213 px in Box2D: it can hit another one, which then gets as far. */
const AROUND = 224;
const SHAPES = [circle(6), box(6, 6), capsule(4, 4), polygon([-7, 5, 0, -7, 7, 5])];

const Player = defineComponent("Player", { seat: i32(0) });
/** Disappears after some steps. */
const Shot = defineComponent("Shot", { life: i32(0) });

/** A physics engine with its state in the Arena, as far as this game needs one. */
export interface CaveWorld {
  readonly device: Physics2DDevice;
  /** Only for a backend without static ground: centers and half sizes of boxes. Replaces what the chunk had. */
  putChunk?(cx: number, cy: number, boxes: readonly (readonly number[])[]): void;
  removeChunk?(cx: number, cy: number): void;
  /** Takes the state over from the Arena if it was replaced, and writes back what the engine really holds. */
  reload(): void;
  /** Of the state in the Arena, as it is now. */
  stateBytes(): number;
  /** Of the engine itself, outside of the Arena. */
  memoryBytes(): number;
  /** `awake`, `bodies` and `joints`, and whatever else the backend wants to show. */
  counts(): { readonly awake: number; readonly bodies: number; readonly joints: number } & Readonly<
    Record<string, number>
  >;
}

export interface CaveBackend<W extends CaveWorld = CaveWorld> {
  readonly staticGround?: boolean;
  register(b: AnyAppBuilder): void;
  create(app: App): W;
}

export interface CaveGameOptions<W extends CaveWorld = CaveWorld> {
  readonly backend: CaveBackend<W>;
  /** Center and half size of the merged boxes per chunk, row by row. */
  readonly chunks: readonly (readonly (readonly number[])[])[];
  /** x, y, vx, vy */
  readonly bodies: readonly (readonly number[])[];
  readonly gravity: number;
  /** Default: true. */
  readonly sleep?: boolean;
  /** Every tenth body carries a chain of three. Default: true. */
  readonly links?: boolean;
  readonly maxEntities?: number;
  readonly maxPrediction?: number;
  readonly checkpointEvery?: number;
  /** Without it a chunk is loaded while a body can get near it. */
  readonly loadAll?: boolean;
  readonly controls?: Controls;
  /** Puts the chunks in another order, as a machine does that was elsewhere before. */
  readonly backwards?: boolean;
}

export interface CaveGame<W extends CaveWorld = CaveWorld> {
  readonly app: App;
  readonly input: BlockInput;
  readonly physics: W;
  readonly loadedChunks: () => number;
  /** How often this machine put or removed a chunk. */
  readonly terrainChanges: () => number;
  /** Milliseconds spent so far on finding out which chunks are needed, and on putting and removing them. */
  readonly chunkTime: () => { readonly choose: number; readonly change: number };
}

/** x and y from 0 to 2, shoot, dig. */
export type Controls = (step: number) => readonly [number, number, number, number];

export function caveGame<W extends CaveWorld>(options: CaveGameOptions<W>): CaveGame<W> {
  const { chunks, bodies, gravity, controls = () => [1, 1, 0, 0], backwards = false } = options;
  const input = blockInput({
    name: "cave",
    seats: SEATS,
    byteLength: 4,
    sample: (_app, step, out) => out.set(controls(step)),
  });
  const maxEntities = options.maxEntities ?? 1024;
  const across = Math.sqrt(chunks.length);
  /** How often each chunk was dug, part of the simulation. */
  const digs = defineRawResource("Digs", Math.ceil(chunks.length / 8) * 8);
  /** 1 for chunks that should be loaded. */
  const wanted = new Uint8Array(chunks.length);
  /** Only without static ground: digs of the chunk when it was put, plus 1; 0 if it is not there. */
  const put = new Uint8Array(chunks.length);
  let terrainChanges = 0;
  const chunkTime = { choose: 0, change: 0 };
  let physics!: W;
  let ground!: StaticChunks2D;
  let owner!: EntityId;

  const at = (chunk: number) => [chunk % across, Math.floor(chunk / across)] as const;
  /** Each time one box more is missing, so the others move to another index. */
  const boxesOf = (chunk: number, dug: number) => chunks[chunk]!.filter((_, i) => i >= dug % 8);

  /** Follows from the state alone. */
  const choose = (world: World) => {
    wanted.fill(options.loadAll ? 1 : 0);
    if (options.loadAll) return;
    const inside = (v: number) => Math.min(across - 1, Math.max(0, Math.floor(v / CHUNK_PX)));
    world.query(With(Transform2D), With(RigidBody2D)).each((entity) => {
      const { x, y, width, height } = physics.device.sweptBounds(entity);
      const right = inside(x + width + AROUND);
      const below = inside(y + height + AROUND);
      for (let cy = inside(y - AROUND); cy <= below; cy++) {
        for (let cx = inside(x - AROUND); cx <= right; cx++) wanted[cy * across + cx] = 1;
      }
    });
  };

  const updateTerrain = (world: World) => {
    const started = performance.now();
    choose(world);
    const chosen = performance.now();
    const dug = world.readRawResource(digs);
    for (let k = 0; k < chunks.length; k++) {
      const chunk = backwards ? chunks.length - 1 - k : k;
      const place = at(chunk);
      if (options.backend.staticGround) {
        if (ground.isLoaded(owner, ...place) === (wanted[chunk] === 1)) continue;
        if (wanted[chunk] === 1) ground.put(owner, ...place);
        else ground.remove(owner, ...place);
      } else {
        const state = wanted[chunk] === 1 ? dug[chunk]! + 1 : 0;
        if (put[chunk] === state) continue;
        if (state === 0) physics.removeChunk!(...place);
        else physics.putChunk!(...place, boxesOf(chunk, dug[chunk]!));
        put[chunk] = state;
      }
      terrainChanges++;
    }
    chunkTime.choose += chosen - started;
    chunkTime.change += performance.now() - chosen;
  };

  const dig = (world: World, x: number, y: number) => {
    const chunk = Math.floor(y / CHUNK_PX) * across + Math.floor(x / CHUNK_PX);
    if (chunk < 0 || chunk >= chunks.length) return;
    const dug = world.rawResource(digs);
    dug[chunk] = (dug[chunk]! + 1) % 200;
    if (options.backend.staticGround && ground.isLoaded(owner, ...at(chunk))) {
      ground.put(owner, ...at(chunk));
    }
  };

  const spawnBody = (
    world: World,
    place: { x: number; y: number; vx?: number; vy?: number },
    shape: (typeof SHAPES)[number],
    type = 2,
  ): EntityId => {
    const entity = world.spawn();
    addTransform(world, entity, { x: place.x, y: place.y });
    world.add(entity, RigidBody2D, { type });
    world.add(entity, Velocity2D, { vx: place.vx ?? 0, vy: place.vy ?? 0 });
    world.add(entity, Collider2D, { ...shape, friction: 0.5 });
    return entity;
  };

  const game: Plugin = {
    name: "cave",
    requires: ["physics2d"],
    build(b) {
      b.component(Player, Shot).resource(digs);
      b.startup((app) => {
        const { world } = app;
        owner = world.spawn();
        addTransform(world, owner);
        if (options.backend.staticGround) {
          ground = app.get(StaticGround2D).addSource({
            shapesOf(_owner, cx, cy) {
              const chunk = cy * across + cx;
              return boxesOf(chunk, world.readRawResource(digs)[chunk]!).map(([x, y, w, h]) => ({
                ...box(w!, h!),
                offsetX: x,
                offsetY: y,
              }));
            },
          });
        }
        bodies.forEach(([x, y, vx, vy], i) => {
          const body = spawnBody(world, { x: x!, y: y!, vx, vy }, SHAPES[i % SHAPES.length]!);
          let last = body;
          const links = (options.links ?? true) && i % 10 === 0 ? 3 : 0;
          for (let link = 1; link <= links; link++) {
            const next = spawnBody(world, { x: x! + link * 4, y: y! }, box(3, 1));
            addJoint(world, last, next, { kind: 1, x: x! + link * 4 - 2, y: y! });
            last = next;
          }
        });
      });
      b.system("update", "cave.players", (app) => {
        const { world } = app;
        const seats = readSeats(app);
        const players = world.query(Read(Player), Read(Transform2D), Write(Velocity2D));
        const shots = world.query(Write(Shot));
        return () => {
          for (let seat = 0; seat < SEATS; seat++) {
            if (!seats.joined(seat)) continue;
            const [x, y] = bodies[seat]!;
            world.add(spawnBody(world, { x: x!, y: y! }, circle(7)), Player, { seat });
          }
          const fired: { player: EntityId; x: number; y: number; vx: number }[] = [];
          const gone: EntityId[] = [];
          players.each((player, { seat }, { x, y }, velocity) => {
            if (!seats.taken(seat)) gone.push(player);
            const [right = 1, down = 1, fire, digs] = input.read(app, seat);
            velocity.vx += (right - 1) * 40;
            velocity.vy += (down - 1) * 60;
            if (fire) fired.push({ player, x, y, vx: velocity.vx });
            if (digs) dig(world, x, y);
          });
          shots.each((shot, state) => {
            if (--state.life <= 0) gone.push(shot);
          });
          for (const entity of gone) world.destroyImmediate(entity);
          fired.forEach(({ player, x, y, vx }, i) => {
            const shape = SHAPES[(app.stepIndex + i) % SHAPES.length]!;
            const shot = spawnBody(world, { x, y: y - 14, vx: vx * 2, vy: -300 }, shape);
            world.add(shot, Shot, { life: 40 + (app.stepIndex % 50) });
            if (app.stepIndex % 2 === 0) addJoint(world, player, shot, { kind: 1, x, y: y - 7 });
          });
        };
      });
      b.system("update", "cave.terrain", () => updateTerrain);
    },
  };

  const app = buildTestApp(
    createApp({ seed: 1, stepRate: 60, rollback: true, deterministic: true, maxEntities })
      .use(transformPlugin)
      .use(
        physics2dPlugin({
          backend: {
            name: "cave",
            capabilities: { deterministic: true, rollback: true },
            staticGround: options.backend.staticGround,
            register: (b) => options.backend.register(b),
            create: (app) =>
              Effect.sync(() => {
                physics = options.backend.create(app);
                return physics.device;
              }),
          },
          maxGroundChunks: chunks.length,
          settings: {
            gravityY: gravity,
            unitsPerMeter: 32,
            ...(options.sleep === false && { sleepTime: 0 }),
          },
        }),
      )
      .use(
        netPlugin({
          mode: "rollback",
          seats: SEATS,
          input,
          version: "cave",
          maxPrediction: options.maxPrediction ?? 8,
          checkpointEvery: options.checkpointEvery ?? 10,
        }),
      )
      .use(game),
  );
  return {
    app,
    input,
    get physics() {
      return physics;
    },
    loadedChunks: () => wanted.reduce((count, isLoaded) => count + isLoaded, 0),
    terrainChanges: () => terrainChanges,
    chunkTime: () => ({ ...chunkTime }),
  };
}

export const wander =
  (seed: number): Controls =>
  (step) => {
    const phase = Math.floor((step + seed * 7) / (31 + seed));
    return [(phase * 5) % 3, (phase * 7) % 3, +(step % 13 === seed), +(step % 29 === seed)];
  };

/** Runs steps with the input of both players, without a network. */
export function play(
  { app, input }: CaveGame,
  steps: number,
  controls: (seat: number) => Controls = wander,
): void {
  for (let i = 0; i < steps; i++) {
    writeSeats(app, 3);
    const step = app.stepIndex;
    for (const seat of [0, 1]) input.write(app, seat, Uint8Array.from(controls(seat)(step)));
    app.step();
  }
}
