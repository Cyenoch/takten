/**
 * Head-to-head benchmark: `@takten/ecs` vs bitecs / koota / becsy / miniplex.
 *
 * Every case is verified before it is timed: three rounds on a fresh instance must produce the
 * analytically expected result, otherwise the case is reported as FAILED and not timed.
 * All libraries see the same entity counts, the same initial values, the same warmup and the same
 * number of samples. Values are multiples of 0.25 so Float32 and Float64 stores agree exactly.
 *
 * Run: `bun compare.bench.ts` (JavaScriptCore) or bundle with `bun build --target=node` and run
 * under Node (V8). Optional argument: a substring filter on the scenario name.
 */
import * as becsy from "@lastolivegames/becsy/lib/perf.js";
import * as bit from "bitecs";
import * as koota from "koota";
import { World as MiniplexWorld } from "miniplex";
import {
  Read,
  With,
  Without,
  createWorld,
  defineComponent,
  defineRelation,
  defineTag,
  f32,
  type EntityId,
} from "../src/index";

const N = 10_000;
const VERIFY_ROUNDS = 3;
/**
 * Increment used by the iteration and random-access scenarios. A fraction, not 1: with whole
 * numbers V8 specializes Float32Array arithmetic for small integers and pays a float->int->float
 * round trip per store (3x on `packed_5`), which no real simulation hits. 0.5 is exact in f32.
 */
const STEP = 0.5;
/** koota packs the store index into the low 20 bits of an Entity; masking skips the `entity.id()` call. */
const KOOTA_ID_MASK = 0xfffff;
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

interface Case {
  /** Untimed, runs before every round. */
  readonly prepare?: () => void;
  readonly run: () => void | Promise<void>;
  /** `run` returns a promise that must be awaited (the timed loop awaits only these). */
  readonly async?: boolean;
  /** Result compared against the scenario's expected value after `VERIFY_ROUNDS` rounds. */
  readonly check: () => number;
}

interface Scenario {
  readonly name: string;
  readonly note: string;
  readonly warmup: number;
  readonly samples: number;
  readonly expected: number;
  readonly cases: Record<string, (() => Case | Promise<Case>) | string>;
}

interface Row {
  readonly scenario: string;
  readonly impl: string;
  readonly avgUs?: number;
  readonly p99Us?: number;
  readonly opsPerSec?: number;
  readonly status: string;
}

function shuffledIndices(count: number, seed: number): Int32Array {
  const out = new Int32Array(count);
  for (let i = 0; i < count; i++) out[i] = i;
  let s = seed >>> 0;
  for (let i = count - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    const tmp = out[i] as number;
    out[i] = out[j] as number;
    out[j] = tmp;
  }
  return out;
}

const x0 = (i: number) => i % 100;
const y0 = (i: number) => i % 7;
const vx0 = (i: number) => 0.5 + (i & 3);
const vy0 = (i: number) => 0.25 + (i & 1);

// ---------------------------------------------------------------------------------------------
// becsy helpers: structural work and iteration only exist inside a System, so each case is one
// world with one system, driven by `await world.execute()`.
// ---------------------------------------------------------------------------------------------

function becsyComponent(fields: readonly string[]): any {
  const schema: Record<string, unknown> = {};
  for (const f of fields) schema[f] = becsy.Type.float32;
  return class {
    static schema = schema;
  };
}

async function becsyCase(
  comps: any[],
  build: (sys: any) => void,
  makeSystem: (state: { sum: number }) => any,
  check?: (world: any) => number,
): Promise<Case> {
  const state = { sum: 0 };
  const world = await becsy.World.create({
    defs: [...comps, makeSystem(state)],
    maxEntities: N + 16,
    // The perf build drops shape changes past this limit silently; the default is 2 per entity.
    maxShapeChangesPerFrame: N * 8,
  });
  world.build(build);
  return {
    run: () => world.execute(),
    async: true,
    check: check === undefined ? () => state.sum : () => check(world),
  };
}

// ---------------------------------------------------------------------------------------------
// 1. simple_iter
// ---------------------------------------------------------------------------------------------

function simpleIter(): Scenario {
  let expected = 0;
  for (let i = 0; i < N; i++) expected += x0(i) + y0(i) + VERIFY_ROUNDS * (vx0(i) + vy0(i));

  const eggs = () => {
    const Position = defineComponent("Position", { x: f32(0), y: f32(0) });
    const Velocity = defineComponent("Velocity", { vx: f32(0), vy: f32(0) });
    const world = createWorld({ maxEntities: N, components: [Position, Velocity] });
    for (let i = 0; i < N; i++) {
      const e = world.spawn();
      world.add(e, Position, { x: x0(i), y: y0(i) });
      world.add(e, Velocity, { vx: vx0(i), vy: vy0(i) });
    }
    const q = world.query(Position, Read(Velocity));
    const px = world.col(Position, "x");
    const py = world.col(Position, "y");
    const check = () => {
      let sum = 0;
      // A plain loop: verifying through forEachSlot would pollute the call site that tier measures.
      const slots = q.slots();
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i] as number;
        sum += (px[slot] as number) + (py[slot] as number);
      }
      return sum;
    };
    return { world, q, Position, Velocity, px, py, check };
  };

  return {
    name: "simple_iter",
    note: `${N} entities, Position += Velocity`,
    warmup: 300,
    samples: 2000,
    expected,
    cases: {
      "takten each": () => {
        const { q, check } = eggs();
        return {
          run: () => {
            q.each((_e, pos, vel) => {
              pos.x += vel.vx;
              pos.y += vel.vy;
            });
          },
          check,
        };
      },
      "takten seek": () => {
        const { q, check } = eggs();
        const [pos, vel] = q.cursors;
        return {
          run: () => {
            for (let i = 0, n = q.count(); i < n; i++) {
              q.seek(i);
              pos.x += vel.vx;
              pos.y += vel.vy;
            }
          },
          check,
        };
      },
      "takten forEachSlot": () => {
        const { world, q, Velocity, px, py, check } = eggs();
        const vx = world.col(Velocity, "vx");
        const vy = world.col(Velocity, "vy");
        return {
          run: () => {
            q.forEachSlot((slot) => {
              px[slot] = (px[slot] as number) + (vx[slot] as number);
              py[slot] = (py[slot] as number) + (vy[slot] as number);
            });
          },
          check,
        };
      },
      "takten slots": () => {
        const { world, q, Velocity, px, py, check } = eggs();
        const vx = world.col(Velocity, "vx");
        const vy = world.col(Velocity, "vy");
        return {
          run: () => {
            const slots = q.slots();
            for (let i = 0, n = slots.length; i < n; i++) {
              const slot = slots[i] as number;
              px[slot] = (px[slot] as number) + (vx[slot] as number);
              py[slot] = (py[slot] as number) + (vy[slot] as number);
            }
          },
          check,
        };
      },
      bitecs: () => {
        const world = bit.createWorld();
        const P = { x: new Float32Array(N + 1), y: new Float32Array(N + 1) };
        const V = { vx: new Float32Array(N + 1), vy: new Float32Array(N + 1) };
        for (let i = 0; i < N; i++) {
          const e = bit.addEntity(world);
          bit.addComponent(world, e, P);
          bit.addComponent(world, e, V);
          P.x[e] = x0(i);
          P.y[e] = y0(i);
          V.vx[e] = vx0(i);
          V.vy[e] = vy0(i);
        }
        const terms = [P, V];
        return {
          run: () => {
            const ents = bit.query(world, terms);
            for (let i = 0, n = ents.length; i < n; i++) {
              const e = ents[i] as number;
              P.x[e] = (P.x[e] as number) + (V.vx[e] as number);
              P.y[e] = (P.y[e] as number) + (V.vy[e] as number);
            }
          },
          check: () => {
            let sum = 0;
            for (const e of bit.query(world, terms)) sum += (P.x[e] as number) + (P.y[e] as number);
            return sum;
          },
        };
      },
      koota: () => {
        const Position = koota.trait({ x: 0, y: 0 });
        const Velocity = koota.trait({ vx: 0, vy: 0 });
        const world = koota.createWorld();
        for (let i = 0; i < N; i++) {
          world.spawn(Position({ x: x0(i), y: y0(i) }), Velocity({ vx: vx0(i), vy: vy0(i) }));
        }
        const q = koota.cacheQuery(Position, Velocity);
        return {
          run: () => {
            world.query(q).useStores(([p, v], entities) => {
              for (let i = 0, n = entities.length; i < n; i++) {
                const id = (entities[i] as number) & KOOTA_ID_MASK;
                p.x[id] = (p.x[id] as number) + (v.vx[id] as number);
                p.y[id] = (p.y[id] as number) + (v.vy[id] as number);
              }
            });
          },
          check: () => {
            let sum = 0;
            world.query(q).readEach(([p]) => {
              sum += p.x + p.y;
            });
            return sum;
          },
        };
      },
      becsy: () => {
        const Position = becsyComponent(["x", "y"]);
        const Velocity = becsyComponent(["vx", "vy"]);
        return becsyCase(
          [Position, Velocity],
          (sys) => {
            for (let i = 0; i < N; i++) {
              sys.createEntity(Position, { x: x0(i), y: y0(i) }, Velocity, {
                vx: vx0(i),
                vy: vy0(i),
              });
            }
          },
          (state) =>
            class Move extends becsy.System {
              q = this.query((b: any) => b.current.with(Velocity).and.with(Position).write);
              execute(): void {
                let sum = 0;
                for (const e of this.q.current) {
                  const v = e.read(Velocity);
                  const p = e.write(Position);
                  p.x += v.vx;
                  p.y += v.vy;
                  sum += p.x + p.y;
                }
                state.sum = sum;
              }
            },
        );
      },
      miniplex: () => {
        const world = new MiniplexWorld<{
          position: { x: number; y: number };
          velocity: { vx: number; vy: number };
        }>();
        for (let i = 0; i < N; i++) {
          world.add({
            position: { x: x0(i), y: y0(i) },
            velocity: { vx: vx0(i), vy: vy0(i) },
          });
        }
        const q = world.with("position", "velocity");
        return {
          run: () => {
            const ents = q.entities;
            for (let i = 0, n = ents.length; i < n; i++) {
              const e = ents[i]!;
              e.position.x += e.velocity.vx;
              e.position.y += e.velocity.vy;
            }
          },
          check: () => {
            let sum = 0;
            for (const e of q.entities) sum += e.position.x + e.position.y;
            return sum;
          },
        };
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 2. packed_5
// ---------------------------------------------------------------------------------------------

function packed5(): Scenario {
  const eggs = () => {
    const defs = ["A", "B", "C", "D", "E"].map((n) => defineComponent(n, { v: f32(0) }));
    const [A, B, C, D, E] = defs as [
      (typeof defs)[0],
      (typeof defs)[0],
      (typeof defs)[0],
      (typeof defs)[0],
      (typeof defs)[0],
    ];
    const world = createWorld({ maxEntities: N, components: defs });
    for (let i = 0; i < N; i++) {
      const e = world.spawn();
      for (const def of defs) world.add(e, def);
    }
    const q = world.query(A, B, C, D, E);
    const cols = defs.map((def) => world.col(def, "v"));
    const check = () => {
      let sum = 0;
      // A plain loop: verifying through forEachSlot would pollute the call site that tier measures.
      const slots = q.slots();
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i] as number;
        for (const col of cols) sum += col[slot] as number;
      }
      return sum;
    };
    return { q, cols, check };
  };

  return {
    name: "packed_5",
    note: `${N} entities, read + write 5 components`,
    warmup: 300,
    samples: 2000,
    expected: VERIFY_ROUNDS * 5 * N * STEP,
    cases: {
      "takten each": () => {
        const { q, check } = eggs();
        return {
          run: () => {
            q.each((_e, a, b, c, d, e) => {
              a.v += STEP;
              b.v += STEP;
              c.v += STEP;
              d.v += STEP;
              e.v += STEP;
            });
          },
          check,
        };
      },
      "takten seek": () => {
        const { q, check } = eggs();
        const [a, b, c, d, e] = q.cursors;
        return {
          run: () => {
            for (let i = 0, n = q.count(); i < n; i++) {
              q.seek(i);
              a.v += STEP;
              b.v += STEP;
              c.v += STEP;
              d.v += STEP;
              e.v += STEP;
            }
          },
          check,
        };
      },
      "takten forEachSlot": () => {
        const { q, cols, check } = eggs();
        const [a, b, c, d, e] = cols as [
          Float32Array,
          Float32Array,
          Float32Array,
          Float32Array,
          Float32Array,
        ];
        return {
          run: () => {
            q.forEachSlot((slot) => {
              a[slot] = (a[slot] as number) + STEP;
              b[slot] = (b[slot] as number) + STEP;
              c[slot] = (c[slot] as number) + STEP;
              d[slot] = (d[slot] as number) + STEP;
              e[slot] = (e[slot] as number) + STEP;
            });
          },
          check,
        };
      },
      "takten slots": () => {
        const { q, cols, check } = eggs();
        const [a, b, c, d, e] = cols as [
          Float32Array,
          Float32Array,
          Float32Array,
          Float32Array,
          Float32Array,
        ];
        return {
          run: () => {
            const slots = q.slots();
            for (let i = 0, n = slots.length; i < n; i++) {
              const slot = slots[i] as number;
              a[slot] = (a[slot] as number) + STEP;
              b[slot] = (b[slot] as number) + STEP;
              c[slot] = (c[slot] as number) + STEP;
              d[slot] = (d[slot] as number) + STEP;
              e[slot] = (e[slot] as number) + STEP;
            }
          },
          check,
        };
      },
      bitecs: () => {
        const world = bit.createWorld();
        const comps = [0, 1, 2, 3, 4].map(() => ({ v: new Float32Array(N + 1) }));
        const [A, B, C, D, E] = comps as [
          { v: Float32Array },
          { v: Float32Array },
          { v: Float32Array },
          { v: Float32Array },
          { v: Float32Array },
        ];
        for (let i = 0; i < N; i++) {
          const e = bit.addEntity(world);
          for (const c of comps) bit.addComponent(world, e, c);
        }
        return {
          run: () => {
            const ents = bit.query(world, comps);
            for (let i = 0, n = ents.length; i < n; i++) {
              const id = ents[i] as number;
              A.v[id] = (A.v[id] as number) + STEP;
              B.v[id] = (B.v[id] as number) + STEP;
              C.v[id] = (C.v[id] as number) + STEP;
              D.v[id] = (D.v[id] as number) + STEP;
              E.v[id] = (E.v[id] as number) + STEP;
            }
          },
          check: () => {
            let sum = 0;
            for (const id of bit.query(world, comps)) {
              for (const c of comps) sum += c.v[id] as number;
            }
            return sum;
          },
        };
      },
      koota: () => {
        const A = koota.trait({ v: 0 });
        const B = koota.trait({ v: 0 });
        const C = koota.trait({ v: 0 });
        const D = koota.trait({ v: 0 });
        const E = koota.trait({ v: 0 });
        const world = koota.createWorld();
        for (let i = 0; i < N; i++) world.spawn(A, B, C, D, E);
        const q = koota.cacheQuery(A, B, C, D, E);
        return {
          run: () => {
            world.query(q).useStores(([a, b, c, d, e], entities) => {
              for (let i = 0, n = entities.length; i < n; i++) {
                const id = (entities[i] as number) & KOOTA_ID_MASK;
                a.v[id] = (a.v[id] as number) + STEP;
                b.v[id] = (b.v[id] as number) + STEP;
                c.v[id] = (c.v[id] as number) + STEP;
                d.v[id] = (d.v[id] as number) + STEP;
                e.v[id] = (e.v[id] as number) + STEP;
              }
            });
          },
          check: () => {
            let sum = 0;
            world.query(q).readEach(([a, b, c, d, e]) => {
              sum += a.v + b.v + c.v + d.v + e.v;
            });
            return sum;
          },
        };
      },
      becsy: () => {
        const comps = [0, 1, 2, 3, 4].map(() => becsyComponent(["v"]));
        const [A, B, C, D, E] = comps;
        return becsyCase(
          comps,
          (sys) => {
            for (let i = 0; i < N; i++) sys.createEntity(A, B, C, D, E);
          },
          (state) =>
            class Bump extends becsy.System {
              q = this.query((b: any) => b.current.with(A, B, C, D, E).write);
              execute(): void {
                let sum = 0;
                for (const ent of this.q.current) {
                  const a = ent.write(A);
                  a.v += STEP;
                  sum += a.v;
                  const b = ent.write(B);
                  b.v += STEP;
                  sum += b.v;
                  const c = ent.write(C);
                  c.v += STEP;
                  sum += c.v;
                  const d = ent.write(D);
                  d.v += STEP;
                  sum += d.v;
                  const e = ent.write(E);
                  e.v += STEP;
                  sum += e.v;
                }
                state.sum = sum;
              }
            },
        );
      },
      miniplex: () => {
        type V = { v: number };
        const world = new MiniplexWorld<{ a: V; b: V; c: V; d: V; e: V }>();
        for (let i = 0; i < N; i++) {
          world.add({ a: { v: 0 }, b: { v: 0 }, c: { v: 0 }, d: { v: 0 }, e: { v: 0 } });
        }
        const q = world.with("a", "b", "c", "d", "e");
        return {
          run: () => {
            const ents = q.entities;
            for (let i = 0, n = ents.length; i < n; i++) {
              const ent = ents[i]!;
              ent.a.v += STEP;
              ent.b.v += STEP;
              ent.c.v += STEP;
              ent.d.v += STEP;
              ent.e.v += STEP;
            }
          },
          check: () => {
            let sum = 0;
            for (const ent of q.entities) sum += ent.a.v + ent.b.v + ent.c.v + ent.d.v + ent.e.v;
            return sum;
          },
        };
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 3. frag_iter
// ---------------------------------------------------------------------------------------------

function fragIter(): Scenario {
  const eggs = () => {
    const Data = defineComponent("Data", { v: f32(0) });
    const tags = LETTERS.map((l) => defineTag(l));
    const world = createWorld({ maxEntities: N, components: [Data, ...tags] });
    for (let i = 0; i < N; i++) {
      const e = world.spawn();
      world.add(e, Data);
      world.addTag(e, tags[i % 26]!);
    }
    const q = world.query(Data);
    const col = world.col(Data, "v");
    const check = () => {
      let sum = 0;
      // A plain loop: verifying through forEachSlot would pollute the call site that tier measures.
      const slots = q.slots();
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i] as number;
        sum += col[slot] as number;
      }
      return sum;
    };
    return { q, col, check };
  };

  return {
    name: "frag_iter",
    note: `${N} entities over 26 exclusive tags, iterate the shared Data`,
    warmup: 300,
    samples: 2000,
    expected: VERIFY_ROUNDS * N * STEP,
    cases: {
      "takten each": () => {
        const { q, check } = eggs();
        return {
          run: () => {
            q.each((_e, data) => {
              data.v += STEP;
            });
          },
          check,
        };
      },
      "takten seek": () => {
        const { q, check } = eggs();
        const [data] = q.cursors;
        return {
          run: () => {
            for (let i = 0, n = q.count(); i < n; i++) {
              q.seek(i);
              data.v += STEP;
            }
          },
          check,
        };
      },
      "takten forEachSlot": () => {
        const { q, col, check } = eggs();
        return {
          run: () => {
            q.forEachSlot((slot) => {
              col[slot] = (col[slot] as number) + STEP;
            });
          },
          check,
        };
      },
      "takten slots": () => {
        const { q, col, check } = eggs();
        return {
          run: () => {
            const slots = q.slots();
            for (let i = 0, n = slots.length; i < n; i++) {
              const slot = slots[i] as number;
              col[slot] = (col[slot] as number) + STEP;
            }
          },
          check,
        };
      },
      bitecs: () => {
        const world = bit.createWorld();
        const Data = { v: new Float32Array(N + 1) };
        const tags = LETTERS.map(() => ({}));
        for (let i = 0; i < N; i++) {
          const e = bit.addEntity(world);
          bit.addComponent(world, e, Data);
          bit.addComponent(world, e, tags[i % 26]);
        }
        const terms = [Data];
        return {
          run: () => {
            const ents = bit.query(world, terms);
            for (let i = 0, n = ents.length; i < n; i++) {
              const id = ents[i] as number;
              Data.v[id] = (Data.v[id] as number) + STEP;
            }
          },
          check: () => {
            let sum = 0;
            for (const id of bit.query(world, terms)) sum += Data.v[id] as number;
            return sum;
          },
        };
      },
      koota: () => {
        const Data = koota.trait({ v: 0 });
        const tags = LETTERS.map(() => koota.trait());
        const world = koota.createWorld();
        for (let i = 0; i < N; i++) world.spawn(Data, tags[i % 26]!);
        const q = koota.cacheQuery(Data);
        return {
          run: () => {
            world.query(q).useStores(([d], entities) => {
              for (let i = 0, n = entities.length; i < n; i++) {
                const id = (entities[i] as number) & KOOTA_ID_MASK;
                d.v[id] = (d.v[id] as number) + STEP;
              }
            });
          },
          check: () => {
            let sum = 0;
            world.query(q).readEach(([d]) => {
              sum += d.v;
            });
            return sum;
          },
        };
      },
      becsy: () => {
        const Data = becsyComponent(["v"]);
        const tags = LETTERS.map(() => becsyComponent([]));
        return becsyCase(
          [Data, ...tags],
          (sys) => {
            for (let i = 0; i < N; i++) sys.createEntity(Data, tags[i % 26]);
          },
          (state) =>
            class Bump extends becsy.System {
              q = this.query((b: any) => b.current.with(Data).write);
              execute(): void {
                let sum = 0;
                for (const ent of this.q.current) {
                  const d = ent.write(Data);
                  d.v += STEP;
                  sum += d.v;
                }
                state.sum = sum;
              }
            },
        );
      },
      miniplex: () => {
        const world = new MiniplexWorld<Record<string, any>>();
        for (let i = 0; i < N; i++) world.add({ data: { v: 0 }, [LETTERS[i % 26]!]: true });
        const q = world.with("data");
        return {
          run: () => {
            const ents = q.entities;
            for (let i = 0, n = ents.length; i < n; i++) ents[i]!.data.v += STEP;
          },
          check: () => {
            let sum = 0;
            for (const ent of q.entities) sum += ent.data.v;
            return sum;
          },
        };
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 4. selective_query
//    "sel20": Position ∧ Sel ∧ ¬Blocked. Sel on 25%, Blocked on 5% (all inside Sel) -> 20% hits.
//    "sparse2": Position ∧ Rare. Rare on 2%.
// ---------------------------------------------------------------------------------------------

const isSel = (i: number) => i % 4 === 0;
const isBlocked = (i: number) => i % 20 === 0;
const isRare = (i: number) => i % 50 === 0;
const RARE_V = 2.5;

function selective(kind: "sel20" | "sparse2"): Scenario {
  const hits = kind === "sel20" ? N / 5 : N / 50;
  const step = kind === "sel20" ? STEP : RARE_V;

  const eggs = () => {
    const Position = defineComponent("Position", { x: f32(0) });
    const Rare = defineComponent("Rare", { v: f32(0) }, { storage: "sparse", capacity: N / 50 });
    const Sel = defineTag("Sel");
    const Blocked = defineTag("Blocked");
    const world = createWorld({ maxEntities: N, components: [Position, Rare, Sel, Blocked] });
    for (let i = 0; i < N; i++) {
      const e = world.spawn();
      world.add(e, Position);
      if (isSel(i)) world.addTag(e, Sel);
      if (isBlocked(i)) world.addTag(e, Blocked);
      if (isRare(i)) world.add(e, Rare, { v: RARE_V });
    }
    const all = world.query(Position);
    const px = world.col(Position, "x");
    const check = () => {
      let sum = 0;
      // A plain loop: verifying through forEachSlot would pollute the call site that tier measures.
      const slots = all.slots();
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i] as number;
        sum += px[slot] as number;
      }
      return sum;
    };
    return { world, Position, Rare, Sel, Blocked, px, check };
  };

  const eggsCases: Scenario["cases"] =
    kind === "sel20"
      ? {
          "takten each": () => {
            const { world, Position, Sel, Blocked, check } = eggs();
            const q = world.query(Position, With(Sel), Without(Blocked));
            return {
              run: () => {
                q.each((_e, pos) => {
                  pos.x += STEP;
                });
              },
              check,
            };
          },
          "takten seek": () => {
            const { world, Position, Sel, Blocked, check } = eggs();
            const q = world.query(Position, With(Sel), Without(Blocked));
            const [pos] = q.cursors;
            return {
              run: () => {
                for (let i = 0, n = q.count(); i < n; i++) {
                  q.seek(i);
                  pos.x += STEP;
                }
              },
              check,
            };
          },
          "takten forEachSlot": () => {
            const { world, Position, Sel, Blocked, px, check } = eggs();
            const q = world.query(Position, With(Sel), Without(Blocked));
            return {
              run: () => {
                q.forEachSlot((slot) => {
                  px[slot] = (px[slot] as number) + STEP;
                });
              },
              check,
            };
          },
          "takten slots": () => {
            const { world, Position, Sel, Blocked, px, check } = eggs();
            const q = world.query(Position, With(Sel), Without(Blocked));
            return {
              run: () => {
                const slots = q.slots();
                for (let i = 0, n = slots.length; i < n; i++) {
                  const slot = slots[i] as number;
                  px[slot] = (px[slot] as number) + STEP;
                }
              },
              check,
            };
          },
        }
      : {
          "takten each": () => {
            const { world, Position, Rare, check } = eggs();
            const q = world.query(Position, Read(Rare));
            return {
              run: () => {
                q.each((_e, pos, rare) => {
                  pos.x += rare.v;
                });
              },
              check,
            };
          },
          "takten seek": () => {
            const { world, Position, Rare, check } = eggs();
            const q = world.query(Position, Read(Rare));
            const [pos, rare] = q.cursors;
            return {
              run: () => {
                for (let i = 0, n = q.count(); i < n; i++) {
                  q.seek(i);
                  pos.x += rare.v;
                }
              },
              check,
            };
          },
          "takten forEachSlot": () => {
            const { world, Position, Rare, px, check } = eggs();
            const q = world.query(Position, Read(Rare));
            const rv = world.col(Rare, "v");
            return {
              run: () => {
                q.forEachSlot((slot, e) => {
                  px[slot] = (px[slot] as number) + (rv[world.indexOf(e, Rare)] as number);
                });
              },
              check,
            };
          },
        };

  return {
    name: kind === "sel20" ? "selective_20" : "selective_2",
    note:
      kind === "sel20"
        ? `${N} entities, Position ∧ Sel ∧ ¬Blocked -> ${hits} hits`
        : `${N} entities, Position ∧ Rare (2% subset) -> ${hits} hits`,
    warmup: 300,
    samples: 2000,
    expected: VERIFY_ROUNDS * hits * step,
    cases: {
      ...eggsCases,
      bitecs: () => {
        const world = bit.createWorld();
        const P = { x: new Float32Array(N + 1) };
        const R = { v: new Float32Array(N + 1) };
        const Sel = {};
        const Blocked = {};
        for (let i = 0; i < N; i++) {
          const e = bit.addEntity(world);
          bit.addComponent(world, e, P);
          if (isSel(i)) bit.addComponent(world, e, Sel);
          if (isBlocked(i)) bit.addComponent(world, e, Blocked);
          if (isRare(i)) {
            bit.addComponent(world, e, R);
            R.v[e] = RARE_V;
          }
        }
        const terms = kind === "sel20" ? [P, Sel, bit.Not(Blocked)] : [P, R];
        const all = [P];
        return {
          run:
            kind === "sel20"
              ? () => {
                  const ents = bit.query(world, terms);
                  for (let i = 0, n = ents.length; i < n; i++) {
                    const id = ents[i] as number;
                    P.x[id] = (P.x[id] as number) + STEP;
                  }
                }
              : () => {
                  const ents = bit.query(world, terms);
                  for (let i = 0, n = ents.length; i < n; i++) {
                    const id = ents[i] as number;
                    P.x[id] = (P.x[id] as number) + (R.v[id] as number);
                  }
                },
          check: () => {
            let sum = 0;
            for (const id of bit.query(world, all)) sum += P.x[id] as number;
            return sum;
          },
        };
      },
      koota: () => {
        const Position = koota.trait({ x: 0 });
        const Rare = koota.trait({ v: 0 });
        const Sel = koota.trait();
        const Blocked = koota.trait();
        const world = koota.createWorld();
        for (let i = 0; i < N; i++) {
          const e = world.spawn(Position);
          if (isSel(i)) e.add(Sel);
          if (isBlocked(i)) e.add(Blocked);
          if (isRare(i)) e.add(Rare({ v: RARE_V }));
        }
        const selQ = koota.cacheQuery(Position, Sel, koota.Not(Blocked));
        const rareQ = koota.cacheQuery(Position, Rare);
        const allQ = koota.cacheQuery(Position);
        return {
          run:
            kind === "sel20"
              ? () => {
                  world.query(selQ).useStores(([p], entities) => {
                    for (let i = 0, n = entities.length; i < n; i++) {
                      const id = (entities[i] as number) & KOOTA_ID_MASK;
                      p.x[id] = (p.x[id] as number) + STEP;
                    }
                  });
                }
              : () => {
                  world.query(rareQ).useStores(([p, r], entities) => {
                    for (let i = 0, n = entities.length; i < n; i++) {
                      const id = (entities[i] as number) & KOOTA_ID_MASK;
                      p.x[id] = (p.x[id] as number) + (r.v[id] as number);
                    }
                  });
                },
          check: () => {
            let sum = 0;
            world.query(allQ).readEach(([p]) => {
              sum += p.x;
            });
            return sum;
          },
        };
      },
      becsy: () => {
        const Position = becsyComponent(["x"]);
        const Rare = becsyComponent(["v"]);
        const Sel = becsyComponent([]);
        const Blocked = becsyComponent([]);
        return becsyCase(
          [Position, Rare, Sel, Blocked],
          (sys) => {
            for (let i = 0; i < N; i++) {
              const args: unknown[] = [Position];
              if (isSel(i)) args.push(Sel);
              if (isBlocked(i)) args.push(Blocked);
              if (isRare(i)) args.push(Rare, { v: RARE_V });
              sys.createEntity(...args);
            }
          },
          (state) =>
            kind === "sel20"
              ? class Pick extends becsy.System {
                  q = this.query((b: any) =>
                    b.current.with(Position).write.and.with(Sel).and.without(Blocked),
                  );
                  execute(): void {
                    for (const ent of this.q.current) {
                      ent.write(Position).x += STEP;
                      state.sum += STEP;
                    }
                  }
                }
              : class Pick extends becsy.System {
                  q = this.query((b: any) => b.current.with(Position).write.and.with(Rare));
                  execute(): void {
                    for (const ent of this.q.current) {
                      const v = ent.read(Rare).v;
                      ent.write(Position).x += v;
                      state.sum += v;
                    }
                  }
                },
        );
      },
      miniplex: () => {
        const world = new MiniplexWorld<{
          position: { x: number };
          rare?: { v: number };
          sel?: true;
          blocked?: true;
        }>();
        for (let i = 0; i < N; i++) {
          const e: {
            position: { x: number };
            rare?: { v: number };
            sel?: true;
            blocked?: true;
          } = { position: { x: 0 } };
          if (isSel(i)) e.sel = true;
          if (isBlocked(i)) e.blocked = true;
          if (isRare(i)) e.rare = { v: RARE_V };
          world.add(e);
        }
        const selQ = world.with("position", "sel").without("blocked");
        const rareQ = world.with("position", "rare");
        const allQ = world.with("position");
        return {
          run:
            kind === "sel20"
              ? () => {
                  const ents = selQ.entities;
                  for (let i = 0, n = ents.length; i < n; i++) ents[i]!.position.x += STEP;
                }
              : () => {
                  const ents = rareQ.entities;
                  for (let i = 0, n = ents.length; i < n; i++) {
                    const e = ents[i]!;
                    e.position.x += e.rare.v;
                  }
                },
          check: () => {
            let sum = 0;
            for (const e of allQ.entities) sum += e.position.x;
            return sum;
          },
        };
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 5. entity_cycle / 6. add_remove: structural churn. `check` runs one more half-and-half round and
//    returns `liveAfterFirstHalf * 10 + liveAfterSecondHalf`.
// ---------------------------------------------------------------------------------------------

function entityCycle(): Scenario {
  const COUNT = 1000;
  return {
    name: "entity_cycle",
    note: `create ${COUNT} three-component entities, then destroy them`,
    warmup: 100,
    samples: 500,
    expected: COUNT * 10,
    cases: {
      takten: () => {
        const Position = defineComponent("Position", { x: f32(0), y: f32(0) });
        const Velocity = defineComponent("Velocity", { vx: f32(0), vy: f32(0) });
        const Data = defineComponent("Data", { v: f32(0) });
        const world = createWorld({ maxEntities: COUNT, components: [Position, Velocity, Data] });
        const q = world.query(Position, Velocity, Data);
        const ids: EntityId[] = Array.from({ length: COUNT });
        const create = () => {
          for (let i = 0; i < COUNT; i++) {
            const e = world.spawn();
            world.add(e, Position, { x: i, y: i });
            world.add(e, Velocity, { vx: 1, vy: 1 });
            world.add(e, Data, { v: i });
            ids[i] = e;
          }
        };
        const destroy = () => {
          for (let i = 0; i < COUNT; i++) world.destroyImmediate(ids[i] as EntityId);
        };
        return {
          // The query is resynced after each half: the other libraries update theirs eagerly.
          run: () => {
            create();
            q.count();
            destroy();
            q.count();
          },
          check: () => {
            create();
            const live = q.count();
            destroy();
            return live * 10 + q.count();
          },
        };
      },
      "takten commands": () => {
        const Position = defineComponent("Position", { x: f32(0), y: f32(0) });
        const Velocity = defineComponent("Velocity", { vx: f32(0), vy: f32(0) });
        const Data = defineComponent("Data", { v: f32(0) });
        const world = createWorld({
          maxEntities: COUNT,
          components: [Position, Velocity, Data],
          commandCapacity: COUNT * 4,
        });
        const q = world.query(Position, Velocity, Data);
        const ids: EntityId[] = Array.from({ length: COUNT });
        const create = () => {
          const cmd = world.commands;
          for (let i = 0; i < COUNT; i++) {
            const e = cmd.spawn();
            cmd.add(e, Position, { x: i, y: i });
            cmd.add(e, Velocity, { vx: 1, vy: 1 });
            cmd.add(e, Data, { v: i });
            ids[i] = e;
          }
          world.flush();
        };
        const destroy = () => {
          for (let i = 0; i < COUNT; i++) world.commands.destroy(ids[i] as EntityId);
          world.flush();
        };
        return {
          // The query is resynced after each half: the other libraries update theirs eagerly.
          run: () => {
            create();
            q.count();
            destroy();
            q.count();
          },
          check: () => {
            create();
            const live = q.count();
            destroy();
            return live * 10 + q.count();
          },
        };
      },
      bitecs: () => {
        const world = bit.createWorld();
        const P = { x: new Float32Array(COUNT * 2), y: new Float32Array(COUNT * 2) };
        const V = { vx: new Float32Array(COUNT * 2), vy: new Float32Array(COUNT * 2) };
        const D = { v: new Float32Array(COUNT * 2) };
        const terms = [P, V, D];
        const ids = Array.from<number>({ length: COUNT });
        const create = () => {
          for (let i = 0; i < COUNT; i++) {
            const e = bit.addEntity(world);
            bit.addComponent(world, e, P);
            bit.addComponent(world, e, V);
            bit.addComponent(world, e, D);
            P.x[e] = i;
            P.y[e] = i;
            V.vx[e] = 1;
            V.vy[e] = 1;
            D.v[e] = i;
            ids[i] = e;
          }
        };
        const destroy = () => {
          for (let i = 0; i < COUNT; i++) bit.removeEntity(world, ids[i] as number);
        };
        return {
          run: () => {
            create();
            destroy();
          },
          check: () => {
            create();
            const live = bit.query(world, terms).length;
            destroy();
            return live * 10 + bit.query(world, terms).length;
          },
        };
      },
      koota: () => {
        const Position = koota.trait({ x: 0, y: 0 });
        const Velocity = koota.trait({ vx: 0, vy: 0 });
        const Data = koota.trait({ v: 0 });
        const world = koota.createWorld();
        const q = koota.cacheQuery(Position, Velocity, Data);
        const ids = Array.from<koota.Entity>({ length: COUNT });
        const create = () => {
          for (let i = 0; i < COUNT; i++) {
            ids[i] = world.spawn(
              Position({ x: i, y: i }),
              Velocity({ vx: 1, vy: 1 }),
              Data({ v: i }),
            );
          }
        };
        const destroy = () => {
          for (let i = 0; i < COUNT; i++) (ids[i] as koota.Entity).destroy();
        };
        return {
          run: () => {
            create();
            destroy();
          },
          check: () => {
            create();
            const live = world.query(q).length;
            destroy();
            return live * 10 + world.query(q).length;
          },
        };
      },
      becsy: () => {
        const Position = becsyComponent(["x", "y"]);
        const Velocity = becsyComponent(["vx", "vy"]);
        const Data = becsyComponent(["v"]);
        // Entities created in a frame join queries at the next frame, so the check is
        // `created * 10 + entities still alive from the previous frame`.
        return becsyCase(
          [Position, Velocity, Data],
          () => {},
          (state) =>
            class Cycle extends becsy.System {
              live = this.query(
                (b: any) => b.current.with(Position).and.using(Position, Velocity, Data).write,
              );
              execute(): void {
                let leftover = 0;
                for (const _e of this.live.current) leftover++;
                const made = Array.from<any>({ length: COUNT });
                for (let i = 0; i < COUNT; i++) {
                  made[i] = this.createEntity(
                    Position,
                    { x: i, y: i },
                    Velocity,
                    { vx: 1, vy: 1 },
                    Data,
                    { v: i },
                  );
                }
                for (let i = 0; i < COUNT; i++) made[i].delete();
                state.sum = COUNT * 10 + leftover;
              }
            },
        );
      },
      miniplex: () => {
        type E = {
          position: { x: number; y: number };
          velocity: { vx: number; vy: number };
          data: { v: number };
        };
        const world = new MiniplexWorld<E>();
        const q = world.with("position", "velocity", "data");
        const ids = Array.from<E>({ length: COUNT });
        const create = () => {
          for (let i = 0; i < COUNT; i++) {
            ids[i] = world.add({
              position: { x: i, y: i },
              velocity: { vx: 1, vy: 1 },
              data: { v: i },
            });
          }
        };
        const destroy = () => {
          for (let i = 0; i < COUNT; i++) world.remove(ids[i] as E);
        };
        return {
          run: () => {
            create();
            destroy();
          },
          check: () => {
            create();
            const live = q.entities.length;
            destroy();
            return live * 10 + q.entities.length;
          },
        };
      },
    },
  };
}

function addRemove(): Scenario {
  const COUNT = 5000;
  return {
    name: "add_remove",
    note: `add a component to ${COUNT} live entities, then remove it`,
    warmup: 100,
    samples: 500,
    expected: COUNT * 10,
    cases: {
      takten: () => {
        const Position = defineComponent("Position", { x: f32(0), y: f32(0) });
        const Velocity = defineComponent("Velocity", { vx: f32(0), vy: f32(0) });
        const world = createWorld({ maxEntities: COUNT, components: [Position, Velocity] });
        const ids: EntityId[] = [];
        for (let i = 0; i < COUNT; i++) {
          const e = world.spawn();
          world.add(e, Position);
          ids.push(e);
        }
        const q = world.query(Position, Velocity);
        const add = () => {
          for (let i = 0; i < COUNT; i++) world.add(ids[i] as EntityId, Velocity);
        };
        const remove = () => {
          for (let i = 0; i < COUNT; i++) world.remove(ids[i] as EntityId, Velocity);
        };
        return {
          // The query is resynced after each half: the other libraries update theirs eagerly.
          run: () => {
            add();
            q.count();
            remove();
            q.count();
          },
          check: () => {
            add();
            const live = q.count();
            remove();
            return live * 10 + q.count();
          },
        };
      },
      bitecs: () => {
        const world = bit.createWorld();
        const P = { x: new Float32Array(COUNT + 1), y: new Float32Array(COUNT + 1) };
        const V = { vx: new Float32Array(COUNT + 1), vy: new Float32Array(COUNT + 1) };
        const ids: number[] = [];
        for (let i = 0; i < COUNT; i++) {
          const e = bit.addEntity(world);
          bit.addComponent(world, e, P);
          ids.push(e);
        }
        const terms = [P, V];
        const add = () => {
          for (let i = 0; i < COUNT; i++) bit.addComponent(world, ids[i] as number, V);
        };
        const remove = () => {
          for (let i = 0; i < COUNT; i++) bit.removeComponent(world, ids[i] as number, V);
        };
        return {
          run: () => {
            add();
            remove();
          },
          check: () => {
            add();
            const live = bit.query(world, terms).length;
            remove();
            return live * 10 + bit.query(world, terms).length;
          },
        };
      },
      koota: () => {
        const Position = koota.trait({ x: 0, y: 0 });
        const Velocity = koota.trait({ vx: 0, vy: 0 });
        const world = koota.createWorld();
        const ids: koota.Entity[] = [];
        for (let i = 0; i < COUNT; i++) ids.push(world.spawn(Position));
        const q = koota.cacheQuery(Position, Velocity);
        const add = () => {
          for (let i = 0; i < COUNT; i++) (ids[i] as koota.Entity).add(Velocity);
        };
        const remove = () => {
          for (let i = 0; i < COUNT; i++) (ids[i] as koota.Entity).remove(Velocity);
        };
        return {
          run: () => {
            add();
            remove();
          },
          check: () => {
            add();
            const live = world.query(q).length;
            remove();
            return live * 10 + world.query(q).length;
          },
        };
      },
      becsy: () => {
        const Position = becsyComponent(["x", "y"]);
        const Velocity = becsyComponent(["vx", "vy"]);
        // Check: `entities that received Velocity * 10 + entities still carrying it from the
        // previous frame`.
        return becsyCase(
          [Position, Velocity],
          (sys) => {
            for (let i = 0; i < COUNT; i++) sys.createEntity(Position);
          },
          (state) =>
            class Toggle extends becsy.System {
              all = this.query((b: any) => b.current.with(Position).and.using(Velocity).write);
              moving = this.query((b: any) => b.current.with(Velocity));
              execute(): void {
                let leftover = 0;
                for (const _e of this.moving.current) leftover++;
                let added = 0;
                for (const e of this.all.current) {
                  e.add(Velocity);
                  added++;
                }
                for (const e of this.all.current) e.remove(Velocity);
                state.sum = added * 10 + leftover;
              }
            },
        );
      },
      miniplex: () => {
        type E = { position: { x: number; y: number }; velocity?: { vx: number; vy: number } };
        const world = new MiniplexWorld<E>();
        const ids: E[] = [];
        for (let i = 0; i < COUNT; i++) ids.push(world.add({ position: { x: 0, y: 0 } }));
        const q = world.with("position", "velocity");
        const add = () => {
          for (let i = 0; i < COUNT; i++) {
            world.addComponent(ids[i] as E, "velocity", { vx: 0, vy: 0 });
          }
        };
        const remove = () => {
          for (let i = 0; i < COUNT; i++) world.removeComponent(ids[i] as E, "velocity");
        };
        return {
          run: () => {
            add();
            remove();
          },
          check: () => {
            add();
            const live = q.entities.length;
            remove();
            return live * 10 + q.entities.length;
          },
        };
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 7. random_access
// ---------------------------------------------------------------------------------------------

function randomAccess(): Scenario {
  const PICKS = 5000;
  const order = shuffledIndices(N, 0x9e3779b9).subarray(0, PICKS);

  const eggs = () => {
    const Position = defineComponent("Position", { x: f32(0) });
    const world = createWorld({ maxEntities: N, components: [Position] });
    const ids: EntityId[] = [];
    for (let i = 0; i < N; i++) {
      const e = world.spawn();
      world.add(e, Position);
      ids.push(e);
    }
    const px = world.col(Position, "x");
    const check = () => {
      let sum = 0;
      for (const e of ids) sum += world.getField(e, Position, "x");
      return sum;
    };
    return { world, Position, ids, px, check };
  };

  return {
    name: "random_access",
    note: `${N} entities, ${PICKS} shuffled has + read + write`,
    warmup: 300,
    samples: 2000,
    expected: VERIFY_ROUNDS * PICKS * STEP,
    cases: {
      "takten getField": () => {
        const { world, Position, ids, check } = eggs();
        return {
          run: () => {
            for (let i = 0; i < PICKS; i++) {
              const e = ids[order[i] as number] as EntityId;
              if (world.has(e, Position)) {
                world.setField(e, Position, "x", world.getField(e, Position, "x") + STEP);
              }
            }
          },
          check,
        };
      },
      "takten field": () => {
        const { world, Position, ids, check } = eggs();
        const x = world.field(Position, "x");
        return {
          run: () => {
            for (let i = 0; i < PICKS; i++) {
              const e = ids[order[i] as number] as EntityId;
              if (x.has(e)) x.set(e, x.get(e) + STEP);
            }
          },
          check,
        };
      },
      "takten col": () => {
        const { world, Position, ids, px, check } = eggs();
        return {
          run: () => {
            for (let i = 0; i < PICKS; i++) {
              const e = ids[order[i] as number] as EntityId;
              if (world.has(e, Position)) {
                const slot = world.slotOf(e);
                px[slot] = (px[slot] as number) + STEP;
              }
            }
          },
          check,
        };
      },
      bitecs: () => {
        const world = bit.createWorld();
        const P = { x: new Float32Array(N + 1) };
        const ids: number[] = [];
        for (let i = 0; i < N; i++) {
          const e = bit.addEntity(world);
          bit.addComponent(world, e, P);
          ids.push(e);
        }
        return {
          run: () => {
            for (let i = 0; i < PICKS; i++) {
              const e = ids[order[i] as number] as number;
              if (bit.hasComponent(world, e, P)) P.x[e] = (P.x[e] as number) + STEP;
            }
          },
          check: () => {
            let sum = 0;
            for (const e of ids) sum += P.x[e] as number;
            return sum;
          },
        };
      },
      koota: () => {
        const Position = koota.trait({ x: 0 });
        const world = koota.createWorld();
        const ids: koota.Entity[] = [];
        for (let i = 0; i < N; i++) ids.push(world.spawn(Position));
        const store = koota.getStore(world, Position);
        return {
          run: () => {
            for (let i = 0; i < PICKS; i++) {
              const e = ids[order[i] as number] as koota.Entity;
              if (e.has(Position)) {
                const id = e & KOOTA_ID_MASK;
                store.x[id] = (store.x[id] as number) + STEP;
              }
            }
          },
          check: () => {
            let sum = 0;
            for (const e of ids) sum += e.get(Position)?.x ?? Number.NaN;
            return sum;
          },
        };
      },
      becsy: () => {
        const Position = becsyComponent(["x"]);
        const held: any[] = [];
        return becsyCase(
          [Position],
          (sys) => {
            for (let i = 0; i < N; i++) held.push(sys.createEntity(Position).hold());
          },
          () =>
            class Poke extends becsy.System {
              access = this.query((b: any) => b.using(Position).write);
              execute(): void {
                for (let i = 0; i < PICKS; i++) {
                  const e = held[order[i] as number];
                  if (e.has(Position)) e.write(Position).x += STEP;
                }
              }
            },
          (world) => {
            let sum = 0;
            world.build(() => {
              for (const e of held) sum += e.read(Position).x;
            });
            return sum;
          },
        );
      },
      miniplex: () => {
        type E = { position?: { x: number } };
        const world = new MiniplexWorld<E>();
        const ids: E[] = [];
        for (let i = 0; i < N; i++) ids.push(world.add({ position: { x: 0 } }));
        return {
          run: () => {
            for (let i = 0; i < PICKS; i++) {
              const position = (ids[order[i] as number] as E).position;
              if (position !== undefined) position.x += STEP;
            }
          },
          check: () => {
            let sum = 0;
            for (const e of ids) sum += e.position?.x ?? Number.NaN;
            return sum;
          },
        };
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 8. Relations: 100 parents x 10 children.
// ---------------------------------------------------------------------------------------------

const PARENTS = 100;
const CHILDREN = 1000;
/** Written by every traversal so each visited child is actually consumed. */
let sink = 0;
const NO_RELATIONS = "N/A (no relation / hierarchy feature)";

function relations(phase: "attach" | "traverse" | "cascade"): Scenario {
  /**
   * `spawnAll` creates parents + unattached children, `attach` links them, `traverse` returns the
   * number of children reached from the parents, `destroyParents` destroys the parents (cascading),
   * `live` returns the number of live entities.
   */
  interface Ops {
    spawnAll(): void;
    attach(): void;
    traverse(): number;
    destroyParents(): void;
    live(): number;
  }

  const toCase = (ops: Ops): Case => {
    if (phase === "attach") {
      return {
        prepare: () => {
          ops.destroyParents();
          ops.spawnAll();
        },
        run: () => ops.attach(),
        check: () => ops.traverse() * 10 + (ops.live() - PARENTS - CHILDREN),
      };
    }
    if (phase === "traverse") {
      ops.spawnAll();
      ops.attach();
      let last = 0;
      return {
        run: () => {
          last = ops.traverse();
        },
        check: () => last * 10 + (ops.live() - PARENTS - CHILDREN),
      };
    }
    return {
      prepare: () => {
        ops.spawnAll();
        ops.attach();
      },
      run: () => ops.destroyParents(),
      check: () => CHILDREN * 10 + ops.live(),
    };
  };

  return {
    name: `relation_${phase}`,
    note:
      phase === "attach"
        ? `attach ${CHILDREN} children to ${PARENTS} parents`
        : phase === "traverse"
          ? `visit the ${CHILDREN} children of ${PARENTS} parents`
          : `destroy ${PARENTS} parents, cascading to ${CHILDREN} children`,
    warmup: 100,
    samples: 500,
    expected: CHILDREN * 10,
    cases: {
      takten: () => {
        const ChildOf = defineRelation("ChildOf", { onDeleteTarget: "cascade" });
        const world = createWorld({ maxEntities: PARENTS + CHILDREN, relations: [ChildOf] });
        const parents: EntityId[] = [];
        const children: EntityId[] = [];
        let count = 0;
        const visit = (child: EntityId) => {
          count++;
          sink += child;
        };
        return toCase({
          spawnAll: () => {
            parents.length = 0;
            children.length = 0;
            for (let i = 0; i < PARENTS; i++) parents.push(world.spawn());
            for (let i = 0; i < CHILDREN; i++) children.push(world.spawn());
          },
          attach: () => {
            for (let i = 0; i < CHILDREN; i++) {
              world.relate(children[i] as EntityId, ChildOf, parents[i % PARENTS] as EntityId);
            }
          },
          traverse: () => {
            count = 0;
            for (let i = 0; i < PARENTS; i++)
              world.eachSource(parents[i] as EntityId, ChildOf, visit);
            return count;
          },
          destroyParents: () => {
            for (const p of parents) world.destroyImmediate(p);
            parents.length = 0;
          },
          live: () => world.aliveCount,
        });
      },
      bitecs: () => {
        const world = bit.createWorld();
        const ChildOf = bit.createRelation(bit.withAutoRemoveSubject, bit.makeExclusive);
        const parents: number[] = [];
        const children: number[] = [];
        return toCase({
          spawnAll: () => {
            parents.length = 0;
            children.length = 0;
            for (let i = 0; i < PARENTS; i++) parents.push(bit.addEntity(world));
            for (let i = 0; i < CHILDREN; i++) children.push(bit.addEntity(world));
          },
          attach: () => {
            for (let i = 0; i < CHILDREN; i++) {
              bit.addComponent(
                world,
                children[i] as number,
                ChildOf(parents[i % PARENTS] as number),
              );
            }
          },
          traverse: () => {
            let count = 0;
            for (let i = 0; i < PARENTS; i++) {
              const kids = bit.query(world, [ChildOf(parents[i] as number)]);
              for (let k = 0, n = kids.length; k < n; k++) {
                count++;
                sink += kids[k] as number;
              }
            }
            return count;
          },
          destroyParents: () => {
            for (const p of parents) bit.removeEntity(world, p);
            parents.length = 0;
          },
          live: () => bit.getAllEntities(world).length,
        });
      },
      koota: () => {
        const world = koota.createWorld();
        const ChildOf = koota.relation({ exclusive: true, autoDestroy: "orphan" });
        const Node = koota.trait();
        const all = koota.cacheQuery(Node);
        const parents: koota.Entity[] = [];
        const children: koota.Entity[] = [];
        return toCase({
          spawnAll: () => {
            parents.length = 0;
            children.length = 0;
            for (let i = 0; i < PARENTS; i++) parents.push(world.spawn(Node));
            for (let i = 0; i < CHILDREN; i++) children.push(world.spawn(Node));
          },
          attach: () => {
            for (let i = 0; i < CHILDREN; i++) {
              (children[i] as koota.Entity).add(ChildOf(parents[i % PARENTS] as koota.Entity));
            }
          },
          traverse: () => {
            let count = 0;
            for (let i = 0; i < PARENTS; i++) {
              const kids = world.query(ChildOf(parents[i] as koota.Entity));
              for (let k = 0, n = kids.length; k < n; k++) {
                count++;
                sink += kids[k] as number;
              }
            }
            return count;
          },
          destroyParents: () => {
            for (const p of parents) p.destroy();
            parents.length = 0;
          },
          live: () => world.query(all).length,
        });
      },
      becsy:
        "not measured (becsy models relations as ref fields + backrefs inside Systems; not ported)",
      miniplex: NO_RELATIONS,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

async function runCase(
  scenario: Scenario,
  impl: string,
  make: () => Case | Promise<Case>,
): Promise<Row> {
  const c = await make();
  for (let i = 0; i < VERIFY_ROUNDS; i++) {
    c.prepare?.();
    await c.run();
  }
  const got = c.check();
  if (got !== scenario.expected) {
    process.exitCode = 1;
    return {
      scenario: scenario.name,
      impl,
      status: `FAILED verification: expected ${scenario.expected}, got ${got}`,
    };
  }

  const samples = new Float64Array(scenario.samples);
  let sum = 0;
  if (c.async === true) {
    for (let i = 0; i < scenario.warmup; i++) {
      c.prepare?.();
      await c.run();
    }
    for (let i = 0; i < scenario.samples; i++) {
      c.prepare?.();
      const t0 = performance.now();
      await c.run();
      const dt = performance.now() - t0;
      samples[i] = dt;
      sum += dt;
    }
  } else {
    // Synchronous cases are never awaited, so no microtask turn lands inside their samples.
    for (let i = 0; i < scenario.warmup; i++) {
      c.prepare?.();
      void c.run();
    }
    for (let i = 0; i < scenario.samples; i++) {
      c.prepare?.();
      const t0 = performance.now();
      void c.run();
      const dt = performance.now() - t0;
      samples[i] = dt;
      sum += dt;
    }
  }
  samples.sort();
  const avgMs = sum / scenario.samples;
  return {
    scenario: scenario.name,
    impl,
    avgUs: avgMs * 1000,
    p99Us:
      (samples[Math.min(scenario.samples - 1, Math.floor(scenario.samples * 0.99))] as number) *
      1000,
    opsPerSec: 1000 / avgMs,
    status: "ok",
  };
}

function printScenario(scenario: Scenario, rows: readonly Row[]): void {
  console.log(
    `\n=== ${scenario.name}: ${scenario.note}  (warmup ${scenario.warmup}, samples ${scenario.samples}) ===`,
  );
  const timed = rows.filter((r) => r.avgUs !== undefined);
  const best = Math.min(...timed.map((r) => r.avgUs as number));
  console.log(
    `  ${"implementation".padEnd(22)}${"avg µs".padStart(11)}${"p99 µs".padStart(11)}${"ops/s".padStart(12)}${"vs best".padStart(10)}`,
  );
  for (const r of rows) {
    if (r.avgUs === undefined || r.p99Us === undefined || r.opsPerSec === undefined) {
      console.log(`  ${r.impl.padEnd(22)}${r.status}`);
      continue;
    }
    console.log(
      `  ${r.impl.padEnd(22)}${r.avgUs.toFixed(2).padStart(11)}${r.p99Us.toFixed(2).padStart(11)}${Math.round(r.opsPerSec).toString().padStart(12)}${`${(r.avgUs / best).toFixed(2)}x`.padStart(10)}`,
    );
  }
}

const filter = process.argv[2] ?? "";
const scenarios: (() => Scenario)[] = [
  simpleIter,
  packed5,
  fragIter,
  () => selective("sel20"),
  () => selective("sparse2"),
  entityCycle,
  addRemove,
  randomAccess,
  () => relations("attach"),
  () => relations("traverse"),
  () => relations("cascade"),
];

const runtime =
  typeof Bun !== "undefined"
    ? `Bun ${Bun.version} (JavaScriptCore)`
    : `Node ${process.version} (V8)`;
console.log(`Runtime: ${runtime}`);
console.log("One op = one full round of the scenario. Lower avg/p99 is better.");

for (const make of scenarios) {
  const scenario = make();
  if (!scenario.name.includes(filter)) continue;
  const rows: Row[] = [];
  for (const [impl, entry] of Object.entries(scenario.cases)) {
    if (typeof entry === "string") {
      rows.push({ scenario: scenario.name, impl, status: entry });
      continue;
    }
    rows.push(await runCase(scenario, impl, entry));
  }
  printScenario(scenario, rows);
}
