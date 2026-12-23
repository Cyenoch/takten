import {
  animationPlugin,
  Animations,
  AnimationStateMachine,
  machineParameters,
} from "@takten/animation";
import { Assets } from "@takten/assets";
import { Camera3D } from "@takten/camera";
import type { AnyAppBuilder, App, FrameInfo } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import {
  Billboard3D,
  Environment3D,
  graphics3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  sampleModelAnimation3D,
  Surface3D,
} from "@takten/graphics3d";
import { detCos, detHypot, detSin, type Pose3D } from "@takten/math";
import type { PlatformApi } from "@takten/platform";
import { Render, RenderTarget2D, targetTexture } from "@takten/render";
import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import {
  loadScene,
  onSceneEnter,
  providedScene,
  spawnScene,
  type SceneEnterEvent,
} from "@takten/scene/runtime";
import { Sprite } from "@takten/sprite";
import { addTransform, addTransform3D, Transform2D, Transform3D } from "@takten/transform";
import { UiApi } from "@takten/ui";

import type { Controls } from "./controls";
import { layers, names } from "./layers";
import type { Mode } from "./main";
import { Caught, clearing, Hunt, stones } from "./rules";

export { layers };
const portraitLayer = layers.index("portrait");
const facing = (yaw: number) => ({ qy: detSin(yaw / 2), qw: detCos(yaw / 2) });

export function renderer(builder: AnyAppBuilder, mode: Mode, platform: PlatformApi) {
  if (mode !== "planar") builder.use(graphics3D({ storage: mode }));
  if (mode === "simulation") {
    builder.use(animationPlugin({ names, readText: platform.fetchText }));
    builder.system("update", "foxfire.owl", (app) => {
      const { world } = app;
      const animations = app.get(Animations);
      const assets = app.get(Assets);
      const params = machineParameters(app, animations.machine("owl.machine.json"));
      const owls = world.query(AnimationStateMachine);
      const foxes = world.query(Hunt);
      onSceneEnter(app, (event) => {
        const closeup = event.file === "scenes/perch.scene";
        if (event.reason !== "enter" || (event.file !== clearing && !closeup)) return;
        const roost = loadScene(providedScene(world, "scenes/roost.scene"), {
          components: app.components,
          relations: app.relations,
          resolveAsset: animations.resolveAsset,
          names,
        });
        const { entities } = spawnScene(world, roost);
        const owl = entities.get("owl");
        const head = entities.get("head");
        if (!owl || !head) throw new Error(roost.file + " requires owl and head entities");
        world.add(owl, Model3D, { source: assets.asset("model3d", "owl.voxel"), castShadow: true });
        world.add(head, Model3D, {
          source: assets.asset("model3d", "head.voxel"),
          castShadow: true,
        });
      });
      return () => {
        if (!owls.count() || !foxes.count()) return;
        const owl = owls.first();
        const fox = world.get(foxes.first(), Hunt);
        params.set(owl, "moving", fox.phase === "running" && fox.destination !== 0);
        if (world.events.count(Caught)) params.trigger(owl, "caught");
      };
    });
    builder.system("postUpdate", "foxfire.pose", ({ world }) => {
      const actors = world.query(Hunt, ModelAnimation3D);
      return () =>
        actors.each((_, fox, animation) => {
          animation.weight = fox.stride;
          if (world.events.count(Caught)) animation.clip = "Head turn";
        });
    });
  }
  return pixiRender({ layers });
}

export function attach(builder: AnyAppBuilder) {
  builder.use(pixiText()).use(pixiUi());
}

export function stage(
  app: App,
  event: SceneEnterEvent,
  fox: EntityId,
  input: Controls,
  mode: Mode,
) {
  if (mode === "planar") return;
  const world = app.presentation;
  const render = app.get(Render);
  const ui = app.get(UiApi);
  const assets = app.get(Assets);
  const layout = loadScene(providedScene(app.world, "scenes/meadow.scene"), {
    components: app.presentationComponents,
    relations: app.relations,
    resolveAsset: assets.byPath,
    names,
  });
  const { entities } = spawnScene(world, layout, { ownership: "caller" });
  const owned = [...entities.values()];
  event.context.onCleanup(() => {
    if (!world.disposed) for (const id of owned) world.destroyImmediate(id);
  });
  const spawn = () => {
    const id = world.spawn();
    owned.push(id);
    return id;
  };
  const at = (pose: Partial<Pose3D>) => {
    const id = spawn();
    addTransform3D(world, id, pose);
    return id;
  };
  const actor = entities.get("fox");
  const camera = entities.get("camera");
  const bug = entities.get("firefly");
  if (!actor || !camera || !bug)
    throw new Error(layout.file + " requires fox, camera and firefly entities");
  const glow = world.get(bug, Billboard3D);
  const hover = world.getField(bug, Transform3D, "y");
  const height = world.getField(camera, Camera3D, "height");
  const sky = world.getField(camera, Environment3D, "image");
  const source = assets.asset("model3d", "Fox.glb");
  world.add(actor, Model3D, { source, castShadow: true });
  const playback = world.get(actor, ModelAnimation3D);
  const simulated = mode === "simulation";
  if (simulated && event.reason === "enter") app.world.add(fox, ModelAnimation3D, playback);

  const standing = world.get(actor, Transform3D);
  const portrait = at({ ...standing, x: 0, z: 0, ...facing(0.78) });
  world.add(portrait, Model3D, { source, layer: portraitLayer });
  world.add(portrait, ModelAnimation3D, { ...playback, playing: false, playing2: false });
  const closeup = at({ y: 0.88, z: 4 });
  world.add(closeup, Camera3D, {
    projection: "orthographic",
    height: 1.84,
    layerMask: 1 << portraitLayer,
  });
  world.add(closeup, Environment3D, { image: sky, shadows: false });
  world.add(at({ x: 1, y: 2, z: 2 }), Light3D, {
    layer: portraitLayer,
    kind: "ambient",
    intensity: 2.1,
  });
  const texture = targetTexture(assets, "portrait");
  world.add(closeup, RenderTarget2D, {
    texture,
    width: 256,
    height: 192,
    clearAlpha: 0,
    everyFrames: 4,
  });
  const icon = spawn();
  addTransform(world, icon);
  world.add(icon, Sprite, { layer: layers.index("ui"), texture });

  function prop(
    kind: "box" | "sphere" | "cylinder",
    color: number,
    x: number,
    y: number,
    z: number,
    scaleX: number,
    scaleY: number,
    scaleZ: number,
    yaw = 0,
  ) {
    const id = at({ x, y, z, scaleX, scaleY, scaleZ, ...facing(yaw) });
    world.add(id, Primitive3D, { kind, receiveShadow: true });
    world.add(id, Surface3D, { color });
    return id;
  }

  // Ripples catch the last of the light beyond the shoreline.
  const slate = 0x3e6c80;
  const leaves = 0x308971;
  for (let i = 0; i < 146; i++) {
    const x = ((i * 7.729) % 24) - 12;
    const z = ((i * 4.33) % 16) - 9;
    if (x * x + z * z < 32) continue;
    prop("sphere", slate, x, -0.72, z, 0.28 + (i % 7) * 0.12, 0.024, 0.055);
  }
  for (let i = 0; i < 88; i++) {
    const angle = i * 2.4;
    const radius = 4.16 + (i % 7) * 0.18;
    const x = detCos(angle) * radius,
      z = detSin(angle) * radius * 0.92;
    if (stones.some((p) => (x - p.x) ** 2 + (z - p.z) ** 2 < 1.15)) continue;
    if (simulated && (x + 4.45) ** 2 + z * z < 0.8) continue;
    const s = 0.14 + (i % 4) * 0.07;
    prop("sphere", i % 3 ? leaves : 0x97c765, x, 0.1, z, s * 1.7, s, s * 1.45, angle);
    if (i % 4 === 0) prop("sphere", 0xffd58e, x, 0.12 + s / 2, z, 0.09, 0.09, 0.09);
  }
  for (let i = 0; i < 34; i++) {
    const angle = i * 2.4;
    const radius = 5.65 + (i % 5) * 0.6;
    const x = detCos(angle) * radius,
      z = detSin(angle) * radius;
    const size = 0.4 + (i % 4) * 0.18;
    prop("sphere", slate, x, -0.65, z, size * 2.5, size, size * 1.9);
    if (z > 1 || i % 3 === 0) continue;
    prop("cylinder", 0x664236, x, 0.06, z, 0.28, 1.45, 0.28);
    const autumn = i % 4 === 1;
    prop("sphere", autumn ? 0xb35233 : 0x165d56, x, 0.94, z, size * 2.4, 1.9, size * 2.3);
    prop("sphere", autumn ? 0xeb9142 : leaves, x + 0.1, 1.52, z, size * 1.95, 1.82, size * 1.96);
  }

  const caps = stones.map(({ x, z }, i) => {
    const base = prop("cylinder", 0x183345, x, 0.14, z, 1.38, 0.17, 1.38);
    const cap = prop("cylinder", 0x6fb5a2, x, 0.245, z, 1.15, 0.08, 1.15);
    for (const id of [base, cap]) input.targets.set(id, i + 1);
    return cap;
  });
  let flash = 0;
  event.context.onCleanup(
    app.onceEvent(
      Caught,
      (e) => e.stone,
      () => {
        flash = 1;
      },
    ),
  );
  event.context.onCleanup(
    app.onTimelineSeek(() => {
      flash = 0;
    }),
  );
  const clips = () =>
    render.spatial.kind !== "disabled" ? render.spatial.model(source)?.clips : undefined;
  const draw = ({ alpha, dt }: FrameInfo) => {
    const state = app.world.get(fox, Hunt);
    const { safeArea, scale: unit } = ui.viewport.peek();
    world.set(icon, Transform2D, {
      x: (safeArea.left + 72) * unit,
      y: (safeArea.top + 52) * unit,
      scaleX: unit * 0.45,
      scaleY: unit * 0.45,
    });
    world.setField(
      camera,
      Camera3D,
      "height",
      Math.max(height, ((simulated ? 11 : 10) * render.size.height) / render.size.width),
    );
    let lift = 0;
    for (const stone of stones) {
      const distance = detHypot(stone.x - state.x, stone.z - state.z);
      lift = Math.max(lift, Math.min(1, (1.1 - distance) / 0.6));
    }
    world.set(actor, Transform3D, {
      x: state.x,
      y: standing.y + lift * 0.185,
      z: state.z,
      ...facing(state.yaw),
    });
    if (!simulated)
      world.set(actor, ModelAnimation3D, {
        clip: state.score > 0 ? "Head turn" : playback.clip,
        weight: state.stride,
      });
    const metadata = clips();
    if (metadata) {
      const pose = sampleModelAnimation3D(
        app,
        simulated ? app.world : world,
        simulated ? fox : actor,
        alpha,
        (name) => metadata.find((c) => c.name === name)?.duration,
      );
      if (pose) {
        const held = { ...pose, playing: false, playing2: false };
        if (simulated) world.set(actor, ModelAnimation3D, held);
        world.set(portrait, ModelAnimation3D, held);
      }
    }
    flash = Math.max(0, flash - 3 * dt);
    for (const [i, cap] of caps.entries()) {
      const active = i + 1 === state.gold;
      world.set(cap, Surface3D, {
        color: active ? 0xffba36 : 0x71b9ad,
        emissive: active ? 0xbc620a : 0x103837,
      });
    }
    const point = stones[state.gold - 1]!;
    const y = hover + 0.1 * detSin((app.stepIndex + alpha) * 0.07);
    input.targets.set(bug, state.gold);
    world.set(bug, Transform3D, { ...point, y });
    world.set(bug, Billboard3D, {
      visible: state.phase !== "won",
      width: glow.width + flash * 0.3,
      height: glow.height + flash * 0.3,
    });
  };
  return { draw };
}
