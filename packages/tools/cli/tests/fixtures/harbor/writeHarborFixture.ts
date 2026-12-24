import { join, resolve } from "node:path";

const HARBOR_DIR = import.meta.dir;
const MEDIA_FIXTURES = resolve(HARBOR_DIR, "../../../../media/tests/fixtures");

function silentWav(): Uint8Array {
  const buf = Buffer.alloc(46);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(38, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(2, 40);
  return new Uint8Array(buf);
}

/** Materializes the shared harbor 3D navigation/physics fixture project in `project`. */
export async function writeHarborFixture(project: string, name: string): Promise<void> {
  await Bun.write(
    join(project, "takten.json"),
    JSON.stringify({
      name,
      startScene: "scenes/harbor.scene",
      plugins: [{ use: "@takten/media/collision" }],
    }),
  );
  await Bun.write(join(project, "assets/lift.wav"), silentWav());
  await Bun.write(
    join(project, "collision/gangway.collision.json"),
    Bun.file(join(MEDIA_FIXTURES, "gangway.collision.json")),
  );
  await Bun.write(
    join(project, "collision/gangway.glb"),
    Bun.file(join(MEDIA_FIXTURES, "gangway.glb")),
  );
  await Bun.write(join(project, "scenes/harbor.scene"), Bun.file(join(HARBOR_DIR, "harbor.scene")));
  await Bun.write(
    join(project, "src/harbor.ts"),
    `import { DEFAULT_BUSES } from "@takten/audio";
import { defineComponent, enumField, u32 } from "@takten/ecs";
import { DEFAULT_LAYERS } from "@takten/render";
export const names = {
  bus: DEFAULT_BUSES,
  layer: DEFAULT_LAYERS.defs.map((layer) => layer.name),
  navigation: ["patrol"],
  physics3d: ["harbor", "patrol"],
};
export const harbor = "scenes/harbor.scene";
export const Delivery = defineComponent("Delivery", {
  phase: enumField(["loading", "boarding", "riding", "aiming", "lit"]),
  elapsed: u32(),
  boarding: u32(),
});
`,
  );
  await Bun.write(
    join(project, "src/geometry.ts"),
    `import { baked } from "@project/collision";
import { geometryCatalog3D } from "@takten/physics3d";
export const geometry = geometryCatalog3D(baked);
`,
  );
  await Bun.write(
    join(project, "src/controls.ts"),
    `import { button, defineActions } from "@takten/input";
export const actions = defineActions({ patrol: button({ keys: ["KeyP"] }) });
`,
  );
  await Bun.write(
    join(project, "src/patrol.ts"),
    `import { makeNoise3D, Senses3D } from "@takten/ai/spatial";
import type { Plugin } from "@takten/core";
import { readInput } from "@takten/input";
import { Navigation3D, NavAgent3D, setDestination3D } from "@takten/navigation/spatial";
import { CharacterController3D, CharacterMotor3D, Collider3D, RigidBody3D } from "@takten/physics3d";
import { markSceneOwned } from "@takten/scene/runtime";
import { addTransform3D } from "@takten/transform";
import { actions } from "./controls";
import { Delivery } from "./harbor";

export const patrol: Plugin = {
  name: "patrol",
  requires: ["navigation3d", "perception3d"],
  build(b) {
    b.component(Delivery);
    b.system("update", "patrol.turn", (app) => {
      const { world } = app;
      const nav = app.get(Navigation3D);
      const input = readInput(app, actions);
      const crew = world.query(NavAgent3D);
      const deliveries = world.query(Delivery);
      return () => {
        if (!deliveries.count()) return;
        const player = deliveries.first();
        nav.setLink("lift", world.getField(player, Delivery, "phase") !== "loading");
        if (!crew.count() && input.justPressed("patrol")) {
          for (const z of [-1.74, -1, 1, 1.74]) {
            const outward = Math.abs(z) > 1;
            const sign = outward ? 1 : -1;
            for (let rank = 0; rank < 8; rank++) {
              const id = world.spawn();
              markSceneOwned(world, id);
              const x = 7.25 + sign * (1.48 - rank * 0.42);
              addTransform3D(world, id, { x, y: 4.22, z });
              world.add(id, RigidBody3D, { type: "kinematic" });
              world.add(id, Collider3D, { shape: "capsule", radius: 0.115, halfHeight: 0.085, membership: 2 });
              world.add(id, CharacterController3D, { skin: 0.008, snap: 0.08 });
              world.add(id, CharacterMotor3D);
              world.add(id, Senses3D, { footOffset: 0.21, hearAlongPaths: true, targets: 2, sightRange: 1, memory: 30 });
              world.add(id, NavAgent3D, { drive: true, footOffset: 0.21, speed: 0.75, stopDistance: 0.12, turnRate: 0, horizon: 0.2 });
              setDestination3D(world, id, [7.25 - sign * 1.7, 4, z]);
            }
          }
          makeNoise3D(world, { x: 7.25, y: 4, z: 0 }, 4, player);
        }
      };
    });
  },
};
`,
  );
  await Bun.write(
    join(project, "src/authoring.ts"),
    `import { spatialAuthoring as ai } from "@takten/ai/authoring";
import { authoring as audio } from "@takten/audio/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { spatialAuthoring as navigation } from "@takten/navigation/authoring";
import type { MapRecipe3D } from "@takten/navigation/spatial";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { geometry } from "./geometry";
import { Delivery, harbor, names } from "./harbor";

export const registry = new ComponentRegistry({ names }).use(
  transform,
  ai,
  navigation,
  audio,
  camera,
  graphics,
  physics3dAuthoring(geometry),
  defineAuthoring({
    components: [[Delivery, { fields: { phase: { state: true }, elapsed: { state: true }, boarding: { state: true } } }]],
  }),
);

export const navigation3D: MapRecipe3D[] = [
  {
    name: "patrol",
    scene: harbor,
    profile: { radius: 0.12, height: 0.4, climb: 0.11, slope: 38, cellSize: 0.1, cellHeight: 0.05 },
    links: [
      {
        name: "lift",
        action: "ride",
        start: { point: [1.5, 0.7, 0], horizontal: 0.3, vertical: 0.2 },
        end: { point: [5.5, 4, 0], horizontal: 0.3, vertical: 0.2 },
      },
    ],
  },
];
`,
  );
  await Bun.write(
    join(project, "src/setup.ts"),
    `import { perception3DPlugin } from "@takten/ai/spatial";
import { assetsPlugin } from "@takten/assets";
import { audioPlugin } from "@takten/audio";
import { spatialAudio3D } from "@takten/audio/spatial3d";
import { silentAudio } from "@takten/audio-silent";
import type { GameStart } from "@takten/build/runtime";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions } from "@takten/core";
import { inputPlugin } from "@takten/input";
import { navigation3DPlugin } from "@takten/navigation/spatial";
import { Physics3D, physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { scenesPlugin } from "@takten/scene/runtime";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { actions } from "./controls";
import { geometry } from "./geometry";
import { patrol } from "./patrol";

export const inputs = [actions.resource];

export const setup = Effect.fn("HarborFixture.setup")(function* (
  options: AppOptions,
  start: GameStart,
) {
  const platform = yield* Platform;
  const asset = start.navigation3D?.patrol;
  if (!asset) throw new Error("missing patrol navigation map");
  return createApp({
    maxEntities: 80,
    presentationEntities: 64,
    deterministic: true,
    rollback: true,
    ...options,
  })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(cameraPlugin)
    .use(
      physics3dPlugin({
        backend: rapierPhysics3d(),
        motors: true,
        geometry,
        settings: { gravityY: -18, substeps: 2 },
      }),
    )
    .use(
      audioPlugin({
        backend: silentAudio(),
        spatial3D: spatialAudio3D,
        obstruction: { spatial: Physics3D },
      }),
    )
    .use(navigation3DPlugin(asset, { capacity: 32, starts: 8, expansions: 32, frontier: 256 }))
    .use(perception3DPlugin({ rays: 8, hearing: 16, queue: 64 }))
    .use(patrol)
    .use(headlessRender({ platform }))
    .use(inputPlugin(actions, platform.input));
});
`,
  );
  await Bun.write(
    join(project, "src/main.ts"),
    `export { inputs, setup as configure } from "./setup";\n`,
  );
}
