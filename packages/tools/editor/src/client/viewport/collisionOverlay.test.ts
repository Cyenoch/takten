import { expect, test } from "bun:test";
import { createWorld } from "@takten/ecs";
import { Collider3D } from "@takten/physics3d";
import type { PixiRender } from "@takten/render-pixi";
import { LineSegments, Scene as SpatialScene, Vector3 } from "three";
import { installTestDom } from "../../ui/testDomHarness";
import type { EditView } from "./editView";
import { SpatialView } from "./spatialView";
import { attachColliders, Collider2D, polygon } from "@takten/physics2d";
import { Scene } from "@takten/physics2d/testing";
import { DebugDraw } from "@takten/render";
import {
  addTransform,
  ChildOf,
  GlobalTransform3D,
  PrevTransform3D,
  Transform2D,
  Transform3D,
} from "@takten/transform";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { planarOverlay } from "./collisionOverlay";

test("collision review follows each existing collider while the source and new parts follow the body", () => {
  const world = createWorld({
    components: [Transform3D, PrevTransform3D, GlobalTransform3D, Collider3D],
    relations: [ChildOf],
  });
  const owner = world.spawn();
  world.add(owner, Transform3D, { x: 10, qz: Math.SQRT1_2, qw: Math.SQRT1_2 });
  const child = world.spawn();
  world.relate(child, ChildOf, owner);
  world.add(child, Collider3D, { x: 2, qz: Math.SQRT1_2, qw: Math.SQRT1_2 });
  const view = {
    app: { world },
    entity: (id: string) => ({ body: owner, existing: child })[id],
    cancelGesture() {},
    editor: {
      ui: { state: { selection: [] } },
      running: { state: { resolved: null } },
      viewport: { state: { grid: false } },
      document: { kind: "closed" },
    },
  } as unknown as EditView;
  let draw: ((scene: SpatialScene) => () => void) | undefined;
  const render = {
    size: { width: 640, height: 360 },
    setSpatialOverlay(overlay: typeof draw) {
      draw = overlay;
    },
    setViews() {},
  } as unknown as PixiRender;
  const dom = installTestDom();
  const viewport = new SpatialView(view, render, document.createElement("div"), () => {});
  try {
    viewport.open("main.scene", "3d");
    viewport.setView();
    const mesh = { vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] };
    const parts = [
      { ...mesh, color: 1 },
      { ...mesh, color: 2, child: "existing" },
      { ...mesh, color: 3, child: "new" },
    ];
    const close = viewport.reviewCollision("body", parts);
    const points = () => {
      const scene = new SpatialScene();
      const remove = draw!(scene);
      const result = new Map<number, Vector3>();
      scene.traverse((object) => {
        if (!(object instanceof LineSegments)) return;
        const color = object.material.color.getHex();
        if (parts.some((part) => part.color === color))
          result.set(color, object.localToWorld(new Vector3(1, 0, 0)));
      });
      remove();
      return result;
    };
    const outlines = points();
    expect(outlines.get(1)!.distanceTo(new Vector3(10, 1, 0))).toBeLessThan(1e-5);
    expect(outlines.get(3)).toEqual(outlines.get(1));
    expect(outlines.get(2)!.distanceTo(new Vector3(9, 2, 0))).toBeLessThan(1e-5);
    world.set(child, Collider3D, { x: 4 });
    expect(points().get(2)!.y).toBeCloseTo(4);
    close();
    expect(points().size).toBe(0);
  } finally {
    viewport.dispose();
    dom.cleanup();
  }
});

test("Box2D mask preview matches child hits under scaled and reflected parents", () => {
  const scene = new Scene(box2dForTests());
  try {
    const { app } = scene;
    const { world } = app;
    const parent = world.spawn();
    addTransform(world, parent, { scaleX: 2, scaleY: 2 });
    const body = world.spawn();
    addTransform(world, body);
    world.relate(body, ChildOf, parent);
    const vertices = [0, 0, 10, 0, 10, 10, 0, 10];
    const child = attachColliders(world, body, [polygon(vertices)])[0]!;
    const preview = (placed: boolean) => {
      const debug = new DebugDraw();
      planarOverlay(
        {
          app,
          entity: (id) => (id === "owner" ? body : child),
          reviewCollision(draw) {
            draw(debug);
            return () => {};
          },
        },
        "owner",
        {
          loops: [vertices],
          parts: [{ name: "wall", vertices, ...(placed && { child: "piece" }) }],
        },
        "wall",
        true,
      );
      return debug.shapes.map((s) => s.points);
    };
    app.step();
    expect(scene.physics.overlapPoint(5, 5)).toContain(child);
    expect(scene.physics.overlapPoint(15, 5)).toEqual([]);
    expect(preview(false)).toEqual([vertices, vertices]);

    world.set(parent, Transform2D, { x: 30, scaleX: -2, scaleY: 3 });
    world.set(body, Transform2D, { x: 5 });
    world.set(child, Transform2D, { x: 3, y: 2, rotation: Math.PI / 2 });
    world.set(child, Collider2D, { offsetX: 1, offsetY: 2 });
    app.step();
    const [source, part] = preview(true);
    expect(source).toEqual([20, 0, 30, 0, 30, 10, 20, 10]);
    for (const [i, value] of [16, 5, 16, -5, 26, -5, 26, 5].entries())
      expect(part![i]).toBeCloseTo(value);
    expect(scene.physics.overlapPoint(21, 0)).toContain(child);
    expect(scene.physics.overlapPoint(14, 0)).toEqual([]);
  } finally {
    scene.dispose();
  }
});
