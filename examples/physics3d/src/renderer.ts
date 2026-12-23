import { Camera3D, CameraRig3D, LocalCamera } from "@takten/camera";
import { FRAME_ORDER, type AnyAppBuilder, type App, type FrameInfo } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { NavAgent3D } from "@takten/navigation/spatial";
import { graphics3D, Light3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { affine3D, detAtan2, detCos, detHypot, detSin, type Pose3D } from "@takten/math";
import { CharacterMotor3D, Collider3D } from "@takten/physics3d";
import type { PlatformInput } from "@takten/platform";
import { Render, viewAt } from "@takten/render";
import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import { onSceneEnter, type SceneContext } from "@takten/scene/runtime";
import { addTransform3D, ChildOf, sampleTransform3D, Transform3D } from "@takten/transform";

import { Delivery, harbor, ramp } from "./harbor";
import { Flare, flareRadius, part } from "./rules";

export function renderer(builder: AnyAppBuilder, input: PlatformInput) {
  builder.use(graphics3D({ storage: "presentation" }));
  builder.presentationFrame(
    "harbor.draw",
    (app) => {
      let draw: ((frame: FrameInfo) => void) | undefined;
      onSceneEnter(app, ({ file, context }) => {
        if (file !== harbor) return;
        draw = stage(app, context, input);
        context.onCleanup(() => {
          draw = undefined;
        });
      });
      return (info) => draw?.(info);
    },
    FRAME_ORDER.views - 2,
  );
  return pixiRender();
}

export function attach(builder: AnyAppBuilder) {
  builder.use(pixiText()).use(pixiUi());
}

const ink = 0x162941,
  cobalt = 0x245580,
  cream = 0xfff3d1,
  gold = 0xffbc23;
const coral = 0xf24c42,
  mint = 0x39f3cb,
  lagoon = 0x138393;

const yaw = (angle: number) => ({ qy: detSin(angle / 2), qw: detCos(angle / 2) });
const roll = (angle: number) => ({ qz: detSin(angle / 2), qw: detCos(angle / 2) });
function look(pitch: number, turn: number) {
  const { qy, qw } = yaw(turn);
  const c = detCos(pitch / 2),
    s = detSin(pitch / 2);
  return { qx: qw * s, qy: qy * c, qz: -qy * s, qw: qw * c };
}

function stage(app: App, context: SceneContext, input: PlatformInput) {
  const world = app.presentation;
  const render = app.get(Render);
  const owned: EntityId[] = [];
  context.onCleanup(() => {
    if (!world.disposed) for (const id of owned.reverse()) world.destroyImmediate(id);
  });
  function at(pose: Partial<Pose3D>, parent?: EntityId) {
    const id = world.spawn();
    owned.push(id);
    if (parent !== undefined) world.relate(id, ChildOf, parent);
    addTransform3D(world, id, pose);
    return id;
  }
  function solid(
    parent: EntityId,
    color: number,
    x: number,
    y: number,
    z: number,
    scaleX: number,
    scaleY: number,
    scaleZ: number,
    kind: "box" | "sphere" | "cylinder" = "box",
    rotation: Partial<Pose3D> = {},
  ) {
    const id = at({ x, y, z, scaleX, scaleY, scaleZ, ...rotation }, parent);
    world.add(id, Primitive3D, { kind, castShadow: true, receiveShadow: true });
    world.add(id, Surface3D, { color, roughness: 0.73 });
    return id;
  }
  const props = at({});
  const movers: { source: EntityId; root: EntityId }[] = [];
  function model(name: string) {
    const source = part(app.world, name);
    const root = at(app.world.get(source, Transform3D));
    movers.push({ source, root });
    return root;
  }
  function block(name: string, color: number) {
    const root = model(name);
    const { hx, hy, hz } = app.world.get(part(app.world, name), Collider3D);
    solid(root, color, 0, 0, 0, hx * 2, hy * 2, hz * 2);
    return root;
  }

  const camera = at({});
  world.add(camera, Camera3D, { projection: "orthographic", clearColor: 0x60cdd1 });
  const sun = at({ x: -7, y: 13, z: 5, ...look(-0.99, -0.95) });
  world.add(sun, Light3D, {
    kind: "directional",
    color: 0xffe0ac,
    intensity: 3.1,
    castShadow: true,
    shadowSize: 26,
  });
  world.add(at({}), Light3D, { kind: "ambient", color: 0xbddaff, intensity: 1.85 });

  // Whitecaps, shoals and tugboats below the sorting pier.
  solid(props, 0x269cad, 0, -4.32, 0, 180, 0.5, 180);
  for (let i = 0; i < 114; i++) {
    const x = ((i * 13.67) % 46) - 21,
      z = ((i * 7.71) % 32) - 27;
    solid(
      props,
      i % 3 === 0 ? 0x91e7de : 0x49c2bd,
      x,
      -4.06,
      z,
      0.35 + (i % 6) * 0.19,
      0.035,
      0.14,
      "sphere",
    );
  }
  for (const [x, z, angle] of [
    [-6, -12, 0.24],
    [5, -16, -0.2],
    [18, -13, 0.65],
  ] as const) {
    const boat = at({ x, z, y: -4, ...yaw(angle) });
    solid(boat, ink, 0, 0, 0, 3.8, 0.82, 1.36, "sphere");
    solid(boat, coral, 0, 0.24, 0, 3.6, 0.56, 1.29, "sphere");
    solid(boat, cream, 0.21, 0.65, 0, 1.96, 0.52, 0.91);
    solid(boat, cobalt, 0.21, 0.99, 0, 1.1, 0.33, 0.8);
    solid(boat, gold, 0.21, 1.2, 0, 1.37, 0.13, 1.01);
    solid(boat, ink, -0.73, 0.94, 0, 0.31, 1.02, 0.31, "cylinder");
    for (const side of [-1, 1])
      solid(boat, 0xaff9e9, -2.7, -0.04, side * 0.87, 4.3, 0.05, 0.27, "sphere", yaw(side * 0.21));
  }
  for (const [x, z] of [
    [-13, -9],
    [0, -15],
    [11, -18],
    [21, -8],
  ] as const) {
    const island = at({ x, z, y: -4.1 });
    solid(island, 0x68e3c5, 0, 0.01, 0, 6, 0.16, 4, "sphere");
    solid(island, 0xfcc486, 0, 0.03, 0, 4.8, 0.66, 3.4, "sphere");
    for (let i = 0; i < 3; i++) {
      solid(island, 0x875956, i - 1, 0.9, 0, 0.18, 1.35, 0.18, "cylinder");
      solid(
        island,
        i === 1 ? 0x38af75 : 0x187867,
        i - 1,
        1.58 + i * 0.17,
        0,
        1.4,
        1.8,
        1.4,
        "sphere",
      );
    }
  }

  const floor = block("floor", cream);
  solid(floor, cobalt, 0, -2.13, 0, 7.75, 3.72, 4.95);
  solid(floor, ink, 0, -0.45, 0, 8.08, 0.32, 5.28);
  for (let i = 0; i < 7; i++) {
    solid(floor, lagoon, i - 3, -1.88, 2.48, 0.78, 2.38, 0.12);
    solid(floor, mint, i - 3, -1.24, 2.57, 0.48, 0.24, 0.09);
  }
  for (const side of [-1, 1]) {
    solid(floor, cobalt, -1.6 + side * 0.47, 0.31, -0.44, 0.11, 0.024, 2.9);
    for (let i = 0; i < 4; i++)
      solid(floor, gold, -0.4 + i * 1.1, 0.315, side * 2.3, 0.68, 0.03, 0.16);
  }
  const plate = model("plate");
  solid(plate, ink, 0, -0.015, 0, 1.68, 0.06, 1.47);
  const pad = solid(plate, gold, 0, 0.02, 0, 1.52, 0.05, 1.32);
  block("stop", ink);
  const crate = block("crate", gold);
  for (const side of [-1, 1]) {
    solid(crate, 0xb45022, side * 0.38, 0, 0, 0.12, 1.17, 1.17);
    solid(crate, 0xb45022, 0, side * 0.46, 0, 1.16, 0.1, 1.16);
    solid(crate, cream, side * 0.13, 0.08, 0.58, 0.43, 0.12, 0.05, "box", roll(-side * 0.8));
  }
  solid(crate, cream, 0, -0.05, 0.58, 0.13, 0.42, 0.05);

  const post = model("post");
  solid(post, ink, 0, 0, 0, 0.47, 3.7, 0.47, "cylinder");
  const lamp = solid(post, coral, 0, 1.97, 0, 0.43, 0.32, 0.43, "cylinder");
  const gate = model("gate");
  for (const y of [-0.81, 0.81]) {
    solid(gate, coral, 0, y, 0, 0.23, 0.3, 5.1);
    for (let i = 0; i < 5; i++) solid(gate, cream, 0, y, i - 2, 0.245, 0.31, 0.36);
  }
  for (let i = 0; i < 9; i++) solid(gate, ink, 0, 0, (i - 4) * 0.61, 0.14, 1.4, 0.12);

  const slope = detAtan2(ramp.rise, ramp.width);
  const gangway = at(
    { ...roll(slope), x: 0.15 * detSin(slope), y: ramp.rise / 2 - 0.15 * detCos(slope) },
    model("ramp"),
  );
  const length = detHypot(ramp.width, ramp.rise);
  solid(gangway, cobalt, 0, 0, 0, length, 0.3, ramp.depth);
  for (let i = 0; i < 3; i++) {
    for (const side of [-1, 1])
      solid(gangway, cream, i - 1, 0.16, side * 0.25, 0.16, 0.025, 0.72, "box", yaw(-side * 0.66));
  }

  const lift = block("lift", gold);
  block("lip", ink);
  solid(lift, ink, 0, -0.27, 0, 2.7, 0.16, 3.55);
  solid(lift, lagoon, 0, 0.2, 0, 2.55, 0.05, 3.35);
  solid(lift, mint, 0, 0.24, 0, 1.96, 0.06, 1.96, "cylinder");
  solid(lift, ink, 0, 0.28, 0, 1.63, 0.05, 1.63, "cylinder");
  for (const side of [-1, 1]) {
    solid(lift, gold, side * 0.18, 0.32, 0, 0.18, 0.04, 0.68, "box", yaw(side * 0.7));
    solid(lift, ink, side * 0.87, -4.3, 0, 0.52, 8, 0.52, "cylinder");
  }
  const roof = block("roof", cobalt);
  solid(roof, ink, 0, -4.1, 0, 4.5, 4.23, 4.4);
  solid(roof, cream, 0, 1.87, 0, 4.53, 0.28, 4.43);
  solid(roof, coral, 0, 2.02, 0, 3.1, 0.06, 3.1, "cylinder");
  solid(roof, cream, 0, 2.06, 0, 2.78, 0.05, 2.78, "cylinder");
  for (const x of [-1.5, -0.5, 0.5, 1.5]) solid(roof, mint, x, 0.58, 2.21, 0.64, 1.3, 0.05);

  const beacon = model("beacon");
  solid(beacon, coral, 0, -5.5, 0, 1.42, 9, 1.42, "cylinder");
  for (let i = 0; i < 4; i++) solid(beacon, cream, 0, -2 - i * 2, 0, 1.45, 1, 1.45, "cylinder");
  solid(beacon, ink, 0, -1.02, 0, 2.13, 0.25, 2.13, "cylinder");
  solid(beacon, gold, 0, 0, 0, 1.8, 0.3, 1.8, "cylinder", roll(Math.PI / 2));
  solid(beacon, ink, -0.16, 0, 0, 1.35, 0.15, 1.35, "cylinder", roll(Math.PI / 2));
  const lens = solid(beacon, coral, -0.25, 0, 0, 0.35, 1, 1, "sphere");

  // A courier with an enamel helmet, a pair of lit eyes and a signal antenna.
  const player = part(app.world, "courier");
  const actor = model("courier");
  const local = app.get(LocalCamera).presentation;
  world.add(camera, CameraRig3D, {
    subject: actor,
    mode: "orbit",
    yaw: -0.32,
    pitch: 0.59,
    distance: 20 / detCos(0.59),
  });
  const orbit = at({});
  world.add(orbit, Camera3D, { active: false, clearColor: 0x60cdd1 });
  world.add(orbit, CameraRig3D, {
    mode: "orbit",
    pivotY: 0.4,
    yaw: -0.32,
    pitch: 0.35,
    minPitch: -0.3,
    maxPitch: 1.35,
    distance: 5,
    minDistance: 1.5,
    maxDistance: 10,
    protect: true,
  });
  local.bind3D(orbit, { world: app.world, entity: player });
  context.onCleanup(
    input.onEvent((event) => {
      if (app.executionPhase !== "playing") return;
      if (event.type === "keydown" && event.code === "KeyC") {
        const close = world.getField(camera, Camera3D, "active");
        world.setField(camera, Camera3D, "active", !close);
        world.setField(orbit, Camera3D, "active", close);
      }
      if (event.type !== "pointermove" && event.type !== "wheel") return;
      const view = viewAt(render.displayedViews, event.x, event.y, 0);
      if (view?.cameraWorld !== world || view.camera !== orbit) return;
      if (event.type === "wheel") local.orbit(orbit, { distance: event.dy * 0.01 });
      else if (event.buttons & 1)
        local.orbit(orbit, { yaw: -(event.dx ?? 0) * 0.008, pitch: (event.dy ?? 0) * 0.008 });
    }),
  );
  const suit = at({}, actor);
  solid(suit, coral, 0, -0.25, 0, 0.57, 0.69, 0.53, "sphere");
  solid(suit, ink, 0, -0.1, 0, 0.6, 0.13, 0.59, "cylinder");
  solid(suit, cream, 0, 0.26, 0, 0.95, 0.85, 0.92, "sphere");
  solid(suit, ink, 0, 0.26, 0.24, 0.84, 0.56, 0.55, "sphere");
  solid(suit, gold, 0, -0.19, -0.29, 0.42, 0.52, 0.22);
  solid(suit, ink, 0, 0.74, 0, 0.045, 0.25, 0.045, "cylinder");
  solid(suit, gold, 0, 0.9, 0, 0.2, 0.2, 0.2, "sphere");
  const boots = [-1, 1].map((side) => {
    solid(suit, mint, side * 0.14, 0.28, 0.5, 0.1, 0.18, 0.07, "sphere");
    solid(suit, coral, side * 0.44, 0.23, 0, 0.15, 0.32, 0.29, "sphere");
    solid(suit, cream, side * 0.32, -0.31, 0.06, 0.2, 0.27, 0.24, "sphere");
    return solid(suit, ink, side * 0.15, -0.59, 0.05, 0.25, 0.24, 0.38, "sphere");
  });
  const shot = solid(
    props,
    gold,
    0,
    0,
    0,
    flareRadius * 2,
    flareRadius * 2,
    flareRadius * 2,
    "sphere",
  );
  world.set(shot, Surface3D, { emissive: gold, emissiveIntensity: 2 });
  const crew = app.world.query(NavAgent3D);
  const workers: EntityId[] = [];
  const shots = app.world.query(Flare);
  const wake = Array.from({ length: 12 }, () => solid(props, gold, 0, 0, 0, 0.12, 0.24, 0.12));

  return ({ alpha }: FrameInfo) => {
    for (const { source, root } of movers) {
      world.set(root, Transform3D, affine3D.decompose(sampleTransform3D(app.world, source, alpha)));
    }
    const count = crew.count();
    for (let i = 0; i < Math.max(count, workers.length); i++) {
      const model = (workers[i] ??= solid(
        props,
        i % 2 ? gold : mint,
        0,
        0,
        0,
        0.23,
        0.4,
        0.23,
        "cylinder",
      ));
      world.setField(model, Primitive3D, "visible", i < count);
      if (i < count) {
        const { m03: x, m13: y, m23: z } = sampleTransform3D(app.world, crew.seek(i), alpha);
        world.set(model, Transform3D, { x, y, z });
      }
    }
    const { phase, elapsed } = app.world.get(player, Delivery);
    const courier = world.get(actor, Transform3D);
    const { gait, heading } = app.world.get(player, CharacterMotor3D);
    const stride = Math.min(1, gait / 3);
    world.set(suit, Transform3D, yaw(heading));
    boots.forEach((boot, i) =>
      world.setField(
        boot,
        Transform3D,
        "z",
        0.05 + stride * detSin(elapsed * 0.34 + i * Math.PI) * 0.17,
      ),
    );
    const active = phase !== "loading";
    const lit = phase === "lit";
    world.set(pad, Surface3D, {
      color: active ? mint : gold,
      emissive: active ? lagoon : 0x704411,
    });
    world.set(lamp, Surface3D, {
      color: active ? mint : coral,
      emissive: active ? lagoon : 0x881100,
    });
    world.set(lens, Surface3D, { color: lit ? mint : coral, emissive: lit ? mint : 0x991100 });
    world.setField(shot, Primitive3D, "visible", !!shots.count());
    if (shots.count()) {
      const { m03: x, m13: y, m23: z } = sampleTransform3D(app.world, shots.first(), alpha);
      world.set(shot, Transform3D, { x, y, z });
    }
    const point = world.get(
      lit || phase === "aiming" ? beacon : active ? lift : plate,
      Transform3D,
    );
    wake.forEach((spark, i) => {
      const angle = (i * Math.PI) / 6 + elapsed * 0.04;
      const r = lit ? 1.35 : 0.93;
      world.set(spark, Transform3D, {
        x: point.x + r * detCos(angle),
        y: point.y + (lit ? 0.92 : 0.32) + 0.14 * detSin(3 * angle),
        z: point.z + r * detSin(angle),
        ...roll(angle),
      });
    });

    const { width, height } = render.size;
    const span = Math.max(9.65, (9.5 * height) / width);
    world.setField(camera, Camera3D, "height", span);
    const lead = 1.6 + Math.max(0, Math.min(1, (courier.x - 4) / 2));
    const focus = Math.max(-4.9, Math.min(8.65, courier.x + lead));
    world.set(camera, CameraRig3D, {
      pivotX: focus - courier.x,
      pivotY: Math.max(0, courier.y - 0.7) * 0.75 + 1.03 - courier.y,
      pivotZ: -courier.z,
    });
  };
}
