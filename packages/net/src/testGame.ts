import { defineComponent, defineEvent, f32, i32, Read, Write, type EntityId } from "@takten/ecs";
import { createApp, type AnyPlugin, type App, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createRecorder, type Recorder, type RecorderOptions } from "@takten/replay";

import {
  blockInput,
  hostGame,
  joinGame,
  MemoryNetwork,
  type MemoryNetworkOptions,
  netPlugin,
  NetSeats,
  readSeats,
  type ClientSession,
  type HostOptions,
  type HostSession,
  type JoinOptions,
  type NetOptions,
} from "./index";
import { runScopedSync } from "./testing";

export const SEATS = 4;
const STEP_MS = 1000 / 60;

export const Body = defineComponent("Body", { x: f32(0), y: f32(0), vx: f32(0), vy: f32(0) });
export const Avatar = defineComponent("Avatar", { seat: i32(0), score: i32(0) });
export const Bullet = defineComponent("Bullet", { life: i32(60), owner: i32(0) });
export const Shot = defineEvent("Shot", () => ({ seat: 0 }));

/** What a machine's player does: walks in changing directions and shoots now and then. */
export type Controls = (step: number) => { x: number; y: number; fire: boolean };

const wander =
  (seed: number): Controls =>
  (step) => {
    const phase = Math.floor((step + seed * 7) / (11 + seed));
    return { x: ((phase * 5) % 3) - 1, y: ((phase * 7) % 3) - 1, fire: (step + seed) % 23 === 0 };
  };

export interface MachineOptions {
  readonly controls?: Controls;
  readonly net?: Partial<NetOptions>;
  readonly plugins?: readonly AnyPlugin[];
  /** Runs inside a step, e.g. to make this machine compute something else. */
  readonly sabotage?: (app: App) => void;
  readonly rollback?: boolean;
  readonly crowd?: number;
  readonly record?: Pick<RecorderOptions, "keepSteps">;
}

/** A small game: players walk and shoot, bullets bounce, hits score, and the RNG decides where things appear. */
export function buildGame({
  controls = wander(1),
  net = {},
  plugins = [],
  sabotage,
  rollback = true,
  crowd = 0,
  record,
}: MachineOptions = {}) {
  const sampled: number[] = [];
  const input = blockInput({
    name: "test",
    seats: SEATS,
    byteLength: 3,
    sample(_app, step, out) {
      sampled.push(step);
      const { x, y, fire } = controls(step);
      out.set([x + 1, y + 1, fire ? 1 : 0]);
    },
    predict(block, out) {
      out.set(block);
      out[2] = 0;
    },
    isValid: ([x = 9, y = 9, fire = 9]) => x <= 2 && y <= 2 && fire <= 1,
  });
  const game: Plugin = {
    name: "game",
    build(b) {
      b.component(Body, Avatar, Bullet).event(Shot);
      b.startup(({ world }) => {
        for (let i = 0; i < crowd; i++) {
          const eid = world.spawn();
          world.add(eid, Body, {
            x: world.rng.nextFloat() * 800,
            y: world.rng.nextFloat() * 600,
            vx: i % 7,
            vy: i % 5,
          });
        }
      });
      b.system("update", "game.players", (app) => {
        const { world } = app;
        const seats = readSeats(app);
        const avatars = world.query(Read(Avatar), Write(Body));
        const blocks = Array.from({ length: SEATS }, (_, seat) => input.read(app, seat));
        return () => {
          for (let seat = 0; seat < SEATS; seat++) {
            if (!seats.joined(seat)) continue;
            const eid = world.spawn();
            world.add(eid, Avatar, { seat });
            world.add(eid, Body, {
              x: world.rng.nextFloat() * 800,
              y: world.rng.nextFloat() * 600,
            });
          }
          const gone: EntityId[] = [];
          const shots: { x: number; y: number; seat: number }[] = [];
          avatars.each((eid, avatar, body) => {
            if (!seats.taken(avatar.seat)) {
              gone.push(eid);
              return;
            }
            const [x = 1, y = 1, fire = 0] = blocks[avatar.seat] ?? [];
            body.vx = (x - 1) * 3;
            body.vy = (y - 1) * 3;
            if (fire) shots.push({ x: body.x, y: body.y, seat: avatar.seat });
          });
          for (const eid of gone) world.destroyImmediate(eid);
          for (const { x, y, seat } of shots) {
            world.events.emit(Shot, (ev) => {
              ev.seat = seat;
            });
            const eid = world.spawn();
            world.add(eid, Bullet, { owner: seat });
            world.add(eid, Body, {
              x,
              y,
              vx: world.rng.nextFloat() * 10 - 5,
              vy: world.rng.nextFloat() * 10 - 5,
            });
          }
        };
      });
      b.system("update", "game.move", (app) => {
        const bodies = app.world.query(Write(Body));
        return () => {
          bodies.each((_eid, body) => {
            body.x += body.vx;
            body.y += body.vy;
            if (body.x < 0 || body.x > 800) body.vx = -body.vx;
            if (body.y < 0 || body.y > 600) body.vy = -body.vy;
          });
        };
      });
      b.system("update", "game.bullets", (app) => {
        const { world } = app;
        const bullets = world.query(Write(Bullet));
        return () => {
          const spent: EntityId[] = [];
          bullets.each((eid, bullet) => {
            if (--bullet.life <= 0) spent.push(eid);
          });
          for (const eid of spent) world.destroyImmediate(eid);
          sabotage?.(app);
        };
      });
    },
  };
  const recording = { inputs: [...input.resources, NetSeats], contentHash: "", codeHash: "" };
  const recorder = createRecorder({ ...recording, ...record });
  const builder = createApp({ seed: 7, stepRate: 60, rollback, deterministic: true });
  if (record) builder.use(recorder.plugin);
  for (const plugin of plugins) builder.use(plugin);
  const app = buildTestApp(
    builder
      .use(netPlugin({ mode: "rollback", seats: SEATS, input, version: "test", ...net }))
      .use(game),
  );
  return { app, sampled, recorder, recording };
}

export interface Machine<S> {
  readonly app: App;
  readonly session: S;
  /** The steps local input was read for, in order. */
  readonly sampled: readonly number[];
  /** The state hash at the start of each step, as last computed. */
  readonly hashes: Map<number, number>;
  /** Only records with `record`. */
  readonly recorder: Recorder;
}

/** Several machines on one simulated network. Their frames are out of phase and slightly uneven. */
export class Party {
  readonly network: MemoryNetwork;
  readonly machines: Machine<HostSession | ClientSession>[] = [];
  private frame = 0;

  constructor(conditions: MemoryNetworkOptions = {}) {
    this.network = new MemoryNetwork(conditions);
  }

  get clock() {
    return { now: () => this.network.now };
  }

  host(machine: MachineOptions = {}, options: Partial<HostOptions> = {}): Machine<HostSession> {
    const built = buildGame({ controls: wander(0), ...machine });
    const session = runScopedSync(
      hostGame(built.app, {
        ...options,
        transport: options.transport ?? this.network.host(),
        clock: this.clock,
      }),
    );
    return this.add(built, session);
  }

  join(machine: MachineOptions = {}, options: Partial<JoinOptions> = {}): Machine<ClientSession> {
    const built = buildGame({ controls: wander(this.machines.length), ...machine });
    const session = runScopedSync(
      joinGame(built.app, {
        ...options,
        transport: options.transport ?? this.network.join(),
        clock: this.clock,
      }),
    );
    return this.add(built, session);
  }

  /** `until` ends it early. */
  run(seconds: number, until: () => boolean = () => false): void {
    for (let i = 0; i < seconds * 60 && !until(); i++) {
      this.frame++;
      const share = STEP_MS / (this.machines.length || 1);
      this.machines.forEach(({ app }, index) => {
        this.network.advance(share);
        // Every machine's clock runs at a slightly different rate.
        const drift = 1 + (index - 1) * 0.0005;
        app.frame(((STEP_MS * drift) / 1000) * (this.frame % 2 ? 1.2 : 0.8));
      });
    }
  }

  private add<S extends HostSession | ClientSession>(
    { app, sampled, recorder }: ReturnType<typeof buildGame>,
    session: S,
  ): Machine<S> {
    const hashes = new Map<number, number>();
    app.onAfterStep(() => hashes.set(app.stepIndex, app.world.stateHash()));
    const machine = { app, session, sampled, hashes, recorder };
    this.machines.push(machine);
    return machine;
  }
}

/** The first step for which two machines ended up with different states, among those both computed. */
export function firstDifference(
  a: Machine<unknown>,
  b: Machine<unknown>,
  before: number,
): number | undefined {
  for (const [step, hash] of [...a.hashes].sort(([x], [y]) => x - y)) {
    if (step >= before) return undefined;
    const other = b.hashes.get(step);
    if (other !== undefined && other !== hash) return step;
  }
  return undefined;
}
