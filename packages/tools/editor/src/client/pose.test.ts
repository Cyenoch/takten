import { expect, test } from "bun:test";
import type { ResolvedDocument, ResolvedEntity } from "@takten/scene";

import { poseValues, withPose } from "./pose";

const entity = (id: string, components: ResolvedEntity["components"]): ResolvedEntity => ({
  id,
  parent: null,
  components,
  inherited: null,
});

const document = (...entities: readonly ResolvedEntity[]): ResolvedDocument => ({
  file: "prefabs/hero.prefab",
  entities: new Map(entities.map((e) => [e.id, e])),
  instances: new Map(),
  root: null,
  diagnostics: [],
});

test("only what the pose changed is laid over the document", () => {
  const body = entity("body", { Transform2D: { x: 3 } });
  const source = document(
    entity("pole", { Transform2D: { x: 0.1, rotation: 0.2 }, PointLight2D: { enabled: true } }),
    body,
  );
  // The lights are off in the edit view, which is not a part of the pose.
  const world = (rotation: number) =>
    document(
      entity("pole", {
        Transform2D: { x: 0.1, y: 0, rotation },
        PointLight2D: { enabled: false },
      }),
      entity("body", { Transform2D: { x: 3, y: 0, rotation: 0 } }),
    );
  const shown = withPose(source, poseValues(world(0.2), world(2.25)));
  expect(shown.entities.get("pole")?.components).toEqual({
    Transform2D: { x: 0.1, rotation: 2.25 },
    PointLight2D: { enabled: true },
  });
  expect(shown.entities.get("body")).toBe(body);
});
