import { expect, test } from "bun:test";
import { camera3D, cameraPlugin, cameraShot3D, renderedView } from "@takten/camera";
import { authoring as cameras } from "@takten/camera/authoring";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Physics3D, physics3dPlugin } from "@takten/physics3d";
import { authoring as physics } from "@takten/physics3d/authoring";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { headlessRender } from "@takten/render";
import {
  ComponentRegistry,
  compileChanges,
  compileScene,
  parseDocument,
  patchScene,
  resolveDocument,
  spawnScene,
} from "@takten/scene";
import { transformPlugin } from "@takten/transform";
import { authoring as transforms } from "@takten/transform/authoring";
import { Effect } from "effect";

test("step-zero rig preview follows door edits and matches the first committed Rapier shot", () =>
  runTest(
    Effect.gen(function* () {
      const builder = () =>
        createApp({ maxEntities: 16 })
          .use(transformPlugin)
          .use(physics3dPlugin({ backend: rapierPhysics3d() }))
          .use(cameraPlugin)
          .use(camera3D())
          .use(headlessRender());
      const edit = yield* buildApp(builder().includePresentationComponentsInPreview());
      const game = yield* buildApp(builder());
      const registry = new ComponentRegistry({
        names: { physics3d: ["default"], layer: ["default"] },
      }).use(transforms, physics, cameras);
      const file = "door.scene";
      function scene(x: number) {
        const entities = {
          subject: { Transform3D: {}, RigidBody3D: { type: "fixed" }, Collider3D: {} },
          camera: {
            Transform3D: {},
            Camera3D: {},
            CameraRig3D: { subject: "subject", offsetZ: 6, protect: true },
          },
          door: { Transform3D: { x, z: 3 }, RigidBody3D: { type: "fixed" } },
          panel: { parent: "door", Collider3D: { hz: 0.1 } },
          trigger: { parent: "door", Collider3D: { z: -1, sensor: true } },
        };
        const documents = new Map([
          [file, parseDocument(JSON.stringify({ entities }), file, registry)],
        ]);
        return { documents, resolved: resolveDocument(documents, registry, file) };
      }
      const closed = scene(0);
      const open = scene(10);
      const options = { registry, resolveAsset: () => 0 };
      const compiled = compileScene(file, { ...options, documents: closed.documents });
      const instance = spawnScene(edit.world, compiled);
      spawnScene(game.world, compiled);
      function shot(app: App) {
        app.frame(0);
        const view = renderedView(app);
        if (view?.kind !== "3d") throw Error("expected the door camera");
        return cameraShot3D(view)!;
      }
      expect(shot(game)).toMatchObject({ status: "uncommitted", distance: 6 });
      game.step();
      const reference = shot(game);
      expect(reference.status).toBe("constrained");
      expect(reference.distance).toBeCloseTo(2.87, 3);
      const hash = edit.world.stateHash();
      const preview = shot(edit);
      expect(preview.status).toBe("constrained");
      expect(preview.collider).toBe(instance.entities.get("panel"));
      expect(preview.distance).toBeCloseTo(reference.distance, 5);
      expect(preview.step).toBeUndefined();
      for (let frame = 1; frame < 30; frame++) expect(shot(edit)).toEqual(preview);
      const queries = edit.get(Physics3D).preview!;
      const panel = { x: 0, y: 0, z: 3 };
      const probe = { shape: "sphere", radius: 0.1 } as const;
      expect(queries.overlap(probe, panel)[0]?.collider).toBe(preview.collider);
      const forward = { x: 0, y: 0, z: 1 };
      expect(queries.ray(forward, forward, 5)[0]?.distance).toBeCloseTo(1.9, 4);
      expect(edit.world.stateHash()).toBe(hash);
      patchScene(edit.world, instance, compileChanges(closed.resolved, open.resolved, options));
      expect(shot(edit)).toMatchObject({ status: "clear", distance: 6 });
      expect(queries.overlap(probe, panel)).toEqual([]);
      patchScene(edit.world, instance, compileChanges(open.resolved, closed.resolved, options));
      expect(shot(edit).distance).toBeCloseTo(2.87, 3);
      expect(edit.stepIndex).toBe(0);
      expect(edit.get(Physics3D).stepIndex).toBeUndefined();
      expect(shot(game)).toEqual(reference);
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  ));
