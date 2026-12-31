import { deserialize, serialize } from "node:v8";
import { BuildServiceKey, listProjectFiles, type ModuleContext } from "@takten/build";
import {
  collisionKind,
  collisionLimits,
  placementGeometry,
  registerCollisionOutput,
  type CollisionRecipe,
} from "@takten/build/collision";
import { parseData } from "@takten/commands";
import { geometryCatalog3D, type GeometryInput3D } from "@takten/physics3d";
import { definePlugin, type Project } from "@takten/tools-host";
import { Effect, Layer } from "effect";
import { cached } from "../cache";
import { projectBytes } from "../models/tools/input";
import { bake, physical, type Bake } from "./bake";
import { verifyPlacement } from "./placement";

export const name = "collision";

export async function collisionModule(project: Project, context?: ModuleContext) {
  const read = (file: string, limit = Number.MAX_SAFE_INTEGER) => {
    const bytes = projectBytes(project.root, file, limit);
    context?.recordBakeInput?.(file, bytes);
    return bytes;
  };
  const recipes = listProjectFiles(project.root, /\.collision\.json$/);
  const names = new Map<string, string>();
  const shapes: GeometryInput3D[] = [];
  for (const file of recipes) {
    const recipe = parseData(
      collisionKind,
      new TextDecoder().decode(read(file)),
      file,
    ) as CollisionRecipe;
    registerCollisionOutput(names, recipe.name, file);
    // Placed recipes carry the accepted shapes even during a proxy reimport.
    if (context?.authoringOnly && (recipe.placement || recipe.kind === "mask")) {
      shapes.push(...placementGeometry(recipe));
      continue;
    }
    const { placement, ...input } = recipe;
    const source = read(recipe.source, recipe.limits?.sourceBytes ?? collisionLimits.sourceBytes);
    // Budget diagnostics in the cached result identify the source recipe by file.
    const payload = await cached(project, name, source, { file, input }, async () =>
      serialize(await bake(file, recipe, source)),
    );
    const result: Bake = deserialize(payload);
    if (result.issues.length && !context?.authoringOnly) throw new Error(result.issues.join("\n"));
    if (placement) {
      const document = JSON.parse(new TextDecoder().decode(read(placement.file)));
      verifyPlacement(file, recipe, result, document);
    }
    if (recipe.kind === "mask") continue;
    for (const part of result.parts) shapes.push({ ...physical(part), recipe: recipe.name });
  }
  geometryCatalog3D(shapes);
  return `// Generated from collision recipes.\nexport const baked = ${JSON.stringify(shapes)} as const;\n`;
}

export default definePlugin({
  name,
  requires: [BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const build = yield* BuildServiceKey;
        yield* build.module(
          name,
          { inputs: ["code", "documents", "assetPaths", "assetContent"], source: collisionModule },
          name,
        );
      }),
    ),
});
