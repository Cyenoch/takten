import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createWorld } from "@takten/ecs";
import { defineActions, inputPlugin, readInput, virtualButton } from "@takten/input";
import { headlessForTests } from "@takten/platform/testing";
import { Tables } from "@takten/tables";
import { Action, Aim, buttons } from "./control";

test("RMB, trigger and touch levels share one ADS transition and release guard", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { stepAds, sightBindings } = await import("./ads");
    const touch = virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -60, y: -60 } });
    const actions = defineActions(sightBindings(touch), { worldPointer3D: true });
    const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
    const app = buildTestApp(createApp().use(inputPlugin(actions, platform.input)));
    const input = readInput(app, actions);
    for (const pointerType of ["mouse", "touch"] as const) {
      const event = { id: 1, x: 740, y: 540, pointerType };
      platform.input.emit({
        ...event,
        type: "pointerdown",
        buttons: pointerType === "mouse" ? 2 : 1,
      });
      app.step();
      expect(input.pressed("ads")).toBe(true);
      expect(input.pressed("fire")).toBe(false);
      platform.input.emit({ ...event, type: "pointerup", buttons: 0 });
      app.step();
      expect(input.pressed("ads")).toBe(false);
    }
    platform.input.setGamepads([
      {
        index: 0,
        axes: [],
        buttons: Array.from({ length: 8 }, (_, i) => ({
          pressed: i === 6,
          value: i === 6 ? 1 : 0,
        })),
      },
    ]);
    app.step();
    expect(input.pressed("ads")).toBe(true);
    expect(input.pressed("fire")).toBe(false);
    const { attachments, weapons } = await import("@project/tables");
    const tables = game.app.get(Tables);
    const gun = tables.get(weapons, "kite");
    const optic = tables.get(attachments, "optic-4x-8x");
    const barrel = tables.get(attachments, "stabilizer-3");
    const world = createWorld({ components: [Action, Aim] });
    const scoped = world.spawn();
    world.add(scoped, Aim);
    world.add(scoped, Action);
    const rifle = tables.get(weapons, "summit-bolt");
    const focus = (zoom: number, ownership: "play" | "captured" | "closing" = "play") =>
      world.mutate(scoped, Action, (action) =>
        world.mutate(scoped, Aim, (aim) =>
          stepAds(
            tables,
            aim,
            action,
            { gun: rifle, optic: zoom === 1 ? undefined : optic },
            { levels: buttons.ads, mode: "hold", ownership, allowed: true, zoom },
          ),
        ),
      );
    for (let i = 0; i < 11; i++) focus(1);
    expect(focus(1)).toMatchObject({ height: 20, cone: 90, reach: 32 });
    expect(focus(4)).toMatchObject({ height: 9, cone: 44, reach: 90 });
    expect(focus(8)).toMatchObject({ height: 5, cone: 22, reach: 135 });
    for (const owner of ["captured", "closing"] as const) {
      focus(4, owner);
      expect(world.getField(scoped, Aim, "zoom")).toBe(8);
    }
    focus(1, "captured");
    expect(world.getField(scoped, Aim, "zoom")).toBe(1);
    for (const [tier, duration] of [12, 11, 10, 9].entries()) {
      const actor = world.spawn();
      world.add(actor, Aim);
      world.add(actor, Action);
      const stock = tables
        .all(attachments)
        .find((part) => part.socket === "stock" && part.level === tier);
      const tick = (
        levels: number,
        ownership: "play" | "captured" | "closing" = "play",
        mode: "hold" | "toggle" = "hold",
        zoom = 4,
      ) =>
        world.mutate(actor, Action, (action) =>
          world.mutate(actor, Aim, (aim) =>
            stepAds(
              tables,
              aim,
              action,
              { gun, optic, stock, barrel },
              { levels, ownership, mode, zoom, allowed: true },
            ),
          ),
        );
      expect(tick(0)).toMatchObject({ height: 24, cone: 120, reach: 24, spread: 2, strafe: 1 });
      for (let i = 1; i < duration; i++) {
        const transition = tick(buttons.ads);
        expect(transition.blend).toBeCloseTo(i / duration, 5);
        if (i * 2 === duration) expect(transition.reach).toBeCloseTo(51);
      }
      const aimed = tick(buttons.ads);
      expect(aimed).toMatchObject({ blend: 1, height: 9, cone: 44, reach: 78 });
      expect(aimed.spread).toBeCloseTo(0.9);
      expect(aimed.strafe).toBeCloseTo([0.55, 0.5775, 0.605, 0.6325][tier]!);
      expect(aimed.verticalKick).toBeCloseTo(1.2 * 0.7 * 0.7);
      expect(tick(buttons.ads, "play", "hold", 8)).toMatchObject({
        height: 5,
        cone: 22,
        reach: 78,
      });
      tick(0);
      expect(world.getField(actor, Aim, "ads")).toBe(false);
      tick(buttons.ads, "play", "toggle");
      tick(0, "play", "toggle");
      expect(world.getField(actor, Aim, "ads")).toBe(true);
      tick(buttons.ads, "play", "toggle");
      expect(world.getField(actor, Aim, "ads")).toBe(false);
      const both = buttons.ads | buttons.fire;
      for (const owner of ["captured", "closing", "play"] as const) {
        expect(tick(both, owner)).toMatchObject({ fire: false, blend: 0 });
      }
      expect(tick(0)).toMatchObject({ fire: false, blend: 0 });
      expect(tick(both).fire).toBe(true);
      expect(world.getField(actor, Aim, "ads")).toBe(true);
      expect(tick(0, "closing")).toMatchObject({ fire: false, firePressed: false, blend: 0 });
      expect(tick(both).firePressed).toBe(true);
      expect(tick(buttons.ads | buttons.sprint).blend).toBe(0);
      expect(tick(buttons.ads).blend).toBe(0);
      tick(0);
      expect(tick(buttons.ads).blend).toBeGreaterThan(0);
    }
  } finally {
    await game.close();
  }
}, 30000);
