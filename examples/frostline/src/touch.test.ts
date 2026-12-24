import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Transform3D } from "@takten/transform";
import { UiApi, type InspectedNode } from "@takten/ui";
import { cameraShake } from "./menus";
import { Round, Soldier, relayEntity, visualPrefs } from "./state";

function findNode(
  root: InspectedNode,
  predicate: (node: InspectedNode) => boolean,
): InspectedNode | undefined {
  if (predicate(root)) return root;
  for (const child of root.children) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return undefined;
}

test("two thumbs can walk, aim while moving, push through the fire ring and pull back to track silently", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  try {
    const { app, platform } = game;
    platform.setViewport({ width: 693, height: 390, devicePixelRatio: 2 });
    const player = relayEntity(app.world, "player");
    const hero = () => app.world.get(player, Soldier);
    const z = () => app.world.getField(player, Transform3D, "z");
    const touch = (
      type: "pointerdown" | "pointermove" | "pointerup",
      id: number,
      x: number,
      y: number,
    ) =>
      platform.input.emit({
        type,
        pointerType: "touch",
        id,
        x,
        y,
        buttons: type === "pointerup" ? 0 : 1,
      });
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.frame(3);
    platform.input.emit({ type: "keyup", code: "Enter" });
    const start = z();
    touch("pointerdown", 1, 83, 294);
    touch("pointerdown", 2, 611, 294);
    game.frame();
    touch("pointermove", 1, 83, 248);
    touch("pointermove", 2, 602, 294);
    game.frame(8);
    expect(hero().rifle).toBe(30);
    touch("pointermove", 2, 601, 294);
    game.frame();
    expect(hero().aimX).toBeLessThan(-0.8);
    touch("pointermove", 2, 611, 258);
    game.frame(10);
    expect(hero().aimZ).toBeLessThan(-0.8);
    expect(hero().rifle).toBe(30);
    touch("pointermove", 2, 569, 294);
    game.frame();
    expect(hero().rifle).toBe(29);
    touch("pointermove", 2, 575, 294);
    game.frame(10);
    expect(hero().rifle).toBeLessThan(29);
    expect(z()).toBeLessThan(start);
    touch("pointermove", 2, 542, 294);
    game.frame(10);
    expect(app.world.getField(app.world.query(Round).first(), Round, "heading")).toBe(0);
    expect(hero().weapon).toBe("rifle");
    const remaining = hero().rifle;
    expect(remaining).toBeLessThan(29);
    touch("pointermove", 2, 611, 324);
    game.frame(12);
    expect(hero().aimZ).toBeGreaterThan(0.8);
    expect(hero().rifle).toBe(remaining);
    touch("pointermove", 2, 575, 294);
    game.frame(8);
    expect(hero().rifle).toBe(remaining);
    touch("pointermove", 2, 542, 294);
    game.frame();
    expect(hero().rifle).toBe(remaining - 1);
    touch("pointermove", 1, 83, 340);
    const beforeRelease = z();
    touch("pointerup", 2, 542, 294);
    game.frame(10);
    expect(hero().rifle).toBe(remaining - 1);
    expect(z()).toBeGreaterThan(beforeRelease);
    touch("pointerup", 1, 83, 340);
    platform.input.emit({ type: "keydown", code: "Digit4" });
    game.frame();
    platform.input.emit({ type: "keyup", code: "Digit4" });
    touch("pointerdown", 3, 611, 294);
    touch("pointermove", 3, 620, 294);
    game.frame();
    expect(hero().aimX).toBeLessThan(0);
    touch("pointerup", 3, 620, 294);
    game.frame();
    expect(hero().busy).toBe(0);
    touch("pointerdown", 4, 611, 294);
    touch("pointermove", 4, 621, 294);
    game.frame();
    expect(hero().aimX).toBeCloseTo(1);
    touch("pointerup", 4, 621, 294);
    game.frame();
    expect(hero().busy).toBeGreaterThan(0);
  } finally {
    await game.close();
  }
});

test("touch UI deploys, respects mini-game capsule clearance, opens overlays without stick bleed, and controls pause actions", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  const initialShake = visualPrefs.cameraShake;
  try {
    const { app, platform } = game;
    const ui = app.get(UiApi);
    platform.setViewport({
      width: 693,
      height: 390,
      devicePixelRatio: 2,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      occluded: [{ x: 580, y: 10, width: 87, height: 32 }],
    });
    game.frame(2);

    const screenPoint = (node: InspectedNode) => {
      const { scale } = ui.viewport();
      return {
        x: (node.rect.x + node.rect.width / 2) * scale,
        y: (node.rect.y + node.rect.height / 2) * scale,
      };
    };
    let nextTouchId = 10;
    const tapNode = (label: string) => {
      const node = findNode(ui.inspect(), (n) => n.label === label && n.rect.width > 0);
      expect(node).toBeDefined();
      const at = screenPoint(node!);
      const id = nextTouchId++;
      platform.input.emit({
        type: "pointerdown",
        pointerType: "touch",
        id,
        x: at.x,
        y: at.y,
        buttons: 1,
      });
      game.frame();
      platform.input.emit({
        type: "pointerup",
        pointerType: "touch",
        id,
        x: at.x,
        y: at.y,
        buttons: 0,
      });
      game.frame(3);
      return node!;
    };

    // 1. Title audio button stays clear below the mini-game occluded capsule.
    const soundBtn = findNode(ui.inspect(), (n) => n.label === "Sound on");
    expect(soundBtn).toBeDefined();
    expect(soundBtn!.rect.y * ui.viewport().scale).toBeGreaterThanOrEqual(42);

    // 2. Deploy by tapping DEPLOY on touch screen.
    tapNode("DEPLOY");
    const player = () => relayEntity(app.world, "player");
    expect(app.world.getField(app.world.query(Round).first(), Round, "phase")).toBe("active");

    // 2b. In-game top-right Backpack & Pause buttons stay clear below the mini-game occluded capsule,
    // while top-left Tactical map stays at its normal top edge.
    const hudBackpack = findNode(
      ui.inspect(),
      (n) => n.label === "Backpack" && n.role === "button",
    );
    const hudPause = findNode(ui.inspect(), (n) => n.label === "Pause" && n.role === "button");
    const hudMinimap = findNode(
      ui.inspect(),
      (n) => n.label === "Tactical map" && n.role === "button",
    );
    expect(hudBackpack).toBeDefined();
    expect(hudPause).toBeDefined();
    expect(hudMinimap).toBeDefined();
    expect(hudBackpack!.rect.y * ui.viewport().scale).toBeGreaterThanOrEqual(42);
    expect(hudPause!.rect.y * ui.viewport().scale).toBeGreaterThanOrEqual(42);
    expect(hudMinimap!.rect.y * ui.viewport().scale).toBeLessThan(30);

    // 3. Tapping Tactical map opens map with BACK clear of occluded capsule, without moving player.
    const beforeX = app.world.getField(player(), Transform3D, "x");
    const beforeZ = app.world.getField(player(), Transform3D, "z");
    tapNode("Tactical map");
    const mapDialog = findNode(
      ui.inspect(),
      (n) => n.label === "Tactical map" && n.role === "dialog",
    );
    expect(mapDialog).toBeDefined();
    const mapBack = findNode(ui.inspect(), (n) => n.label === "Back to battle");
    expect(mapBack).toBeDefined();
    expect(mapBack!.rect.y * ui.viewport().scale).toBeGreaterThanOrEqual(42);
    tapNode("Back to battle");
    expect(
      findNode(ui.inspect(), (n) => n.label === "Tactical map" && n.role === "dialog"),
    ).toBeUndefined();
    expect(app.world.getField(player(), Transform3D, "x")).toBeCloseTo(beforeX, 2);
    expect(app.world.getField(player(), Transform3D, "z")).toBeCloseTo(beforeZ, 2);

    // 4. Tapping Frag grenade supply button equips grenade; hold-drag selects another supply via radial wheel.
    tapNode("Frag grenade");
    expect(app.world.getField(player(), Soldier, "weapon")).toBe("grenade");

    const grenadeBtn = findNode(
      ui.inspect(),
      (n) => n.label === "Frag grenade" && n.role === "button",
    );
    expect(grenadeBtn).toBeDefined();
    const gAt = screenPoint(grenadeBtn!);
    const dragId = nextTouchId++;
    platform.input.emit({
      type: "pointerdown",
      pointerType: "touch",
      id: dragId,
      x: gAt.x,
      y: gAt.y,
      buttons: 1,
    });
    game.frame(2);
    // Drag down-right (+120 deg from top) to pick Med kit (index 1 of 3 supplies)
    platform.input.emit({
      type: "pointermove",
      pointerType: "touch",
      id: dragId,
      x: gAt.x + 48,
      y: gAt.y + 30,
      buttons: 1,
    });
    game.frame(2);
    platform.input.emit({
      type: "pointerup",
      pointerType: "touch",
      id: dragId,
      x: gAt.x + 48,
      y: gAt.y + 30,
      buttons: 0,
    });
    game.frame(3);
    expect(app.world.getField(player(), Soldier, "weapon")).toBe("medic");

    // 5. Pause menu: toggle Camera shake, Restart match, and Return to Title.
    tapNode("Pause");
    expect(
      findNode(ui.inspect(), (n) => n.label === "Paused" && n.role === "dialog"),
    ).toBeDefined();
    tapNode("Camera shake");
    expect(cameraShake()).toBe(!initialShake);
    expect(visualPrefs.cameraShake).toBe(!initialShake);

    game.frame(4);
    tapNode("RESTART");
    game.frame(4);
    expect(app.world.getField(app.world.query(Round).first(), Round, "phase")).toBe("active");
    expect(app.world.getField(app.world.query(Round).first(), Round, "elapsed")).toBeLessThan(15);

    tapNode("Pause");
    tapNode("TITLE");
    game.frame(4);
    expect(app.world.getField(app.world.query(Round).first(), Round, "phase")).toBe("menu");
  } finally {
    visualPrefs.cameraShake = initialShake;
    cameraShake.set(initialShake);
    await game.close();
  }
});
