import { expect, test } from "bun:test";
import { authoring as animation } from "@takten/animation/authoring";
import { authoring as physics } from "@takten/physics2d/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { compileDocuments, type TextFiles } from "./sceneCompiler";

function files(folder: string, documents: Record<string, unknown>): TextFiles {
  return {
    folder,
    paths: Object.keys(documents),
    readText: async (path) => JSON.stringify(documents[path]),
  };
}

test("scene compilation identifies visual-only root motion and a second platform writer", async () => {
  const compile = (field: string, competing = false) => {
    const registry = new ComponentRegistry({ names: { physics: ["world"], layer: ["world"] } }).use(
      transform,
      physics,
      { ...animation, presets: [] },
    );
    const player = { clip: "ride.clip.json" };
    const entities = {
      deck: {
        Transform2D: {},
        RigidBody2D: { type: "kinematic" },
        Velocity2D: {},
        KinematicDrive2D: { driver: "rail", source: "clip" },
        ...(competing && { AnimationPlayer: player }),
      },
      rail: { Transform2D: {}, AnimationPlayer: player, RootMotion2D: {} },
    };
    const clip = { length: 1, tracks: { [field]: { keys: { 0: 1, 1: 2 } } } };
    return compileDocuments(
      import.meta.dir,
      { registry },
      files("", { "ride.scene": { entities } }),
      files("assets/", { "ride.clip.json": clip }),
      {},
      async () => ({ assets: new Map(), animations: new Set() }),
    );
  };
  await expect(compile("Transform2D.x")).resolves.toHaveProperty("data");
  await expect(compile("Transform2D.scaleX")).rejects.toThrow(
    /platform "deck", driver "rail".*ride.clip.json.*simulation root/,
  );
  await expect(compile("Transform2D.x", true)).rejects.toThrow(
    /platform "deck".*ride.clip.json Transform2D.x.*conflicts/,
  );
});
