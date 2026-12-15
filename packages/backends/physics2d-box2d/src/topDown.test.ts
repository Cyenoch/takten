import { describe, expect, test } from "bun:test";
import { Physics2D } from "@takten/physics2d";
import { Transform2D } from "@takten/transform";

import { IMPORTS } from "./native";
import { createTopDownScene } from "./testing/topDownScene";

const wasm = new WebAssembly.Module(
  await Bun.file(new URL("../box2d.wasm", import.meta.url)).arrayBuffer(),
);
const instantiate = () => new WebAssembly.Instance(wasm, IMPORTS);

describe("high-density top-down crowd & 4096 queries on Box2D (P1-6 / P1-7)", () => {
  for (const movers of [800, 2048] as const) {
    test(`${movers} footprint movers + 4096 queries: deterministic state/query hash and rollback equivalence`, () => {
      const a = createTopDownScene({
        instance: instantiate(),
        movers,
        queries: 4096,
        mode: "footprint",
      });
      const b = createTopDownScene({
        instance: instantiate(),
        movers,
        queries: 4096,
        mode: "footprint",
      });

      for (let i = 0; i < 6; i++) {
        a.step();
        b.step();
      }
      expect(a.hash()).toBe(b.hash());
      const snap = a.snapshot();

      for (let i = 0; i < 6; i++) {
        a.step();
        b.step();
      }
      const finalHash = a.hash();
      expect(b.hash()).toBe(finalHash);
      expect(a.digest().hits).toBeGreaterThan(0);
      expect(a.imageBytes()).toBeLessThan(4096);

      // Hero must stay free of solid walls throughout.
      const physics = a.app.get(Physics2D);
      const ht = a.world.get(a.hero, Transform2D);
      expect(physics.overlaps(a.heroFoot, ht.x, ht.y)).toBe(false);

      // Restore snapshot into a third fresh WASM instance and verify bit-identical replay.
      const c = createTopDownScene({
        instance: instantiate(),
        movers,
        queries: 4096,
        mode: "footprint",
      });
      c.step();
      c.restore(snap);
      for (let i = 0; i < 6; i++) c.step();
      expect(c.hash()).toBe(finalHash);
      expect(c.digest()).toEqual(a.digest());
    });

    test(`${movers} Box2D dynamic RigidBody2D movers + 4096 queries: deterministic state/query hash and rollback`, () => {
      const steps = movers === 2048 ? 4 : 6;
      const a = createTopDownScene({
        instance: instantiate(),
        movers,
        queries: 4096,
        mode: "rigidbody",
      });
      for (let i = 0; i < steps >> 1; i++) a.step();
      const snap = a.snapshot();
      for (let i = steps >> 1; i < steps; i++) a.step();
      const finalHash = a.hash();
      expect(a.digest().hits).toBeGreaterThan(0);
      expect(a.imageBytes()).toBeGreaterThan(0);

      const restored = createTopDownScene({
        instance: instantiate(),
        movers,
        queries: 4096,
        mode: "rigidbody",
      });
      restored.step();
      restored.restore(snap);
      for (let i = steps >> 1; i < steps; i++) restored.step();
      expect(restored.hash()).toBe(finalHash);
      expect(restored.digest()).toEqual(a.digest());
    });
  }
});
