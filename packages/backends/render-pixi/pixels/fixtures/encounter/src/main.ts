import { visualEffectsPlugin } from "@takten/animation/vfx";
import { spatialEffects } from "@takten/animation/vfx/spatial";
import { assetsPlugin, Assets } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { createApp, FRAME_ORDER, type AppOptions } from "@takten/core";
import { graphics3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { detCos, detSin } from "@takten/math";
import { particlesPlugin } from "@takten/particles";
import { Platform } from "@takten/platform";
import { headlessRender, Render } from "@takten/render";
import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import {
  loadScene,
  onSceneEnter,
  providedScene,
  scenesPlugin,
  spawnScene,
} from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { addTransform3D, Transform3D, transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";

import { casts } from "./casts";
import { controls } from "./controls";
import { mountHud, scale } from "./hud";
import { layers, names } from "./layers";
import { plumeFile } from "./plume";
import { action, duel, encounter, Guardian, scenarios } from "./rules";
import { shield, shieldFile } from "./shield";

export const scenes = scenarios;
export const includedEffects = [shieldFile, plumeFile];
export const inputs = [action.resource];
export const configure = Effect.fn("Duel.configure")(function* (
  options: AppOptions,
  _start?: unknown,
  visuals = true,
) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const ui = uiPlugin({ platform, scale });
  const builder = createApp({
    maxEntities: 64,
    presentationEntities: 256,
    deterministic: true,
    rollback: true,
    ...options,
  })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(encounter)
    .use(graphics3D({ storage: "presentation" }))
    .use(
      headless
        ? headlessRender({ platform, layers })
        : pixiRender(
            platform.name === "web"
              ? { layers, backend: "webgpu", particleCompute: true, fallback: "webgl2" }
              : { layers },
          ),
    )
    .use(particlesPlugin())
    .use(visualEffectsPlugin({ platform, spatial: spatialEffects }))
    .use(textPlugin(headless ? {} : { platform }))
    .use(ui);
  if (!headless) builder.use(pixiText()).use(pixiUi());
  let pose: (() => void) | undefined;
  let draw: (() => void) | undefined;
  builder.beforeStep("input.sample", (app) => {
    const input = controls(app, ui.input);
    const world = app.presentation;
    const render = app.get(Render);
    let hudMounted = false;
    onSceneEnter(app, (event) => {
      if (event.file !== duel && !scenarios.some((scene) => scene.id === event.file)) return;
      const owner = event.instance?.entities.get("guardian");
      if (!owner) throw new Error(duel + " requires guardian");
      const arena = loadScene(providedScene(app.world, "scenes/arena.scene"), {
        components: app.presentationComponents,
        relations: app.relations,
        resolveAsset: app.get(Assets).byPath,
        names,
      });
      const { entities } = spawnScene(world, arena, { ownership: "caller" });
      function entity(name: string) {
        const id = entities.get(name);
        if (!id) throw new Error(arena.file + " requires " + name);
        return id;
      }
      const camera = entity("camera");
      const effects = casts(app, owner, entity, visuals);
      const glass = visuals ? shield(app, owner, entity("shield"), ui.input) : undefined;
      const bands = Array.from({ length: 80 }, (_, i) => {
        const id = world.spawn();
        addTransform3D(world, id, {
          y: 1.8,
          scaleX: 0.28,
          scaleY: 4.8 + 1.6 * detCos(i * 0.4),
          scaleZ: 0.28,
        });
        world.add(id, Primitive3D, { kind: "box" });
        world.add(id, Surface3D, { color: i % 4 === 0 ? 0x2b5674 : 0x13253e });
        return id;
      });
      const shell = entity("shield");
      const core = entity("core");
      if (!hudMounted) {
        app.onDispose(mountHud(app, input));
        hudMounted = true;
      }
      event.context.onCleanup(() => {
        effects.release();
        glass?.release();
        input.clear();
        pose = undefined;
        draw = undefined;
        if (!world.disposed)
          for (const id of [...entities.values(), ...bands]) world.destroyImmediate(id);
      });
      draw = glass?.draw;
      pose = () => {
        const g = app.world.get(owner, Guardian);
        const { width, height } = render.size;
        const viewport = platform.getViewport();
        // Keep the player's feet clear of controls lifted above the home indicator.
        const usable = Math.max(1, viewport.height - 2 * viewport.safeArea.bottom);
        world.setField(
          camera,
          Camera3D,
          "height",
          Math.max((6 * viewport.height) / usable, (6.2 * height) / width),
        );
        const diameter = 2 * g.radius;
        world.set(shell, Transform3D, { scaleX: diameter, scaleY: diameter, scaleZ: diameter });
        const pitch = -0.31;
        const halfYaw = g.orbit / 2;
        world.set(camera, Transform3D, {
          x: 10 * detCos(pitch) * detSin(g.orbit),
          y: 1.7 - 10 * detSin(pitch),
          z: 10 * detCos(pitch) * detCos(g.orbit),
          qx: detCos(halfYaw) * detSin(pitch / 2),
          qy: detSin(halfYaw) * detCos(pitch / 2),
          qz: -detSin(halfYaw) * detSin(pitch / 2),
          qw: detCos(halfYaw) * detCos(pitch / 2),
        });
        const offset = g.ticks * app.stepDt * 0.07;
        bands.forEach((id, i) => {
          const angle = (i * 2 * Math.PI) / bands.length + offset;
          world.set(id, Transform3D, { x: 6.5 * detSin(angle), z: -6.5 * detCos(angle) });
          world.setField(id, Primitive3D, "visible", detCos(angle + g.orbit) > 0);
        });
        const transform = { x: g.x, y: g.y, z: g.z, qy: detSin(g.yaw / 2), qw: detCos(g.yaw / 2) };
        world.set(core, Transform3D, transform);
        world.set(shell, Transform3D, transform);
        effects.pose();
        world.setField(core, Model3D, "visible", g.hp > 0);
        world.setField(shell, Primitive3D, "visible", visuals && g.hp > 0);
      };
    });
    return input.sample;
  });
  builder.presentationFrame("duel.pose", () => () => pose?.(), FRAME_ORDER.poseInput);
  // The shield material consumes the effect sample published for this display.
  builder.presentationFrame("duel.draw", () => () => draw?.());
  return builder;
});
