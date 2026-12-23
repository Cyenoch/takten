import { expect, test } from "bun:test";
import {
  buildScene,
  ComponentRegistry,
  fieldWriteError,
  parseDocument,
  resolveDocument,
} from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { appendColliderVertex, authoring, colliderShapeFields } from "./authoring";

function resolveDrive(links: Record<string, object>) {
  const registry = new ComponentRegistry({ names: { physics: ["world"] } }).use(
    transform,
    authoring,
  );
  const file = "deck.scene";
  const entities = {
    deck: {
      Transform2D: { x: 100 },
      RigidBody2D: { type: "kinematic" },
      Velocity2D: {},
      KinematicDrive2D: { driver: "driver" },
    },
    independent: { Transform2D: {} },
    ...links,
  };
  const doc = parseDocument(JSON.stringify({ entities }), file, registry);
  return resolveDocument(new Map([[file, doc]]), registry, file).diagnostics;
}

const driveCycle = {
  path: "/entities/deck/KinematicDrive2D/driver",
  message: expect.stringMatching(/platform "deck".*driver "driver".*CopyTransform.*cycle/),
};

test("resolved platform drivers reject CopyTransform feedback through a parent and a relay", () => {
  function resolve(parent: string) {
    return resolveDrive({
      marker: { parent, Transform2D: { x: 1 }, CopyTransform: { target: "relay" } },
      relay: { Transform2D: {}, CopyTransform: { target: "pivot" } },
      pivot: { Transform2D: {} },
      driver: { parent: "pivot", Transform2D: {} },
    });
  }
  expect(resolve("independent")).toEqual([]);
  expect(resolve("deck")).toMatchObject([driveCycle]);
});

test("a world-space copy depends on the target's ancestors when relayed in local space", () => {
  function resolve(parent: string, global: boolean) {
    return resolveDrive({
      anchor: { Transform2D: { x: 3 }, CopyTransform: { target: "marker", global } },
      pivot: { parent, Transform2D: {} },
      marker: {
        parent: "pivot",
        Transform2D: {},
        CopyTransform: { target: "driver", global: false },
      },
      driver: { Transform2D: {} },
    });
  }
  expect(resolve("independent", true)).toEqual([]);
  expect(resolve("deck", false)).toEqual([]);
  expect(resolve("deck", true)).toMatchObject([driveCycle]);
});

test("collider switches validate the target geometry using stored coordinates and scalar write permissions", () => {
  const registry = new ComponentRegistry({ names: { physics: ["world"] } }).use(
    transform,
    authoring,
  );
  const type = registry.get("Collider2D")!;
  const chain = { shape: "chain", vertices: { p0x: -96, p1x: -32, p2x: 32, p3x: 96 } };
  const build = (collider: object) => {
    const file = "floor.scene";
    const entities = { floor: { Transform2D: {}, Collider2D: collider } };
    const doc = parseDocument(JSON.stringify({ entities }), file, registry);
    return buildScene(file, { documents: new Map([[file, doc]]), registry });
  };
  expect(() => build({ ...chain, shape: "polygon" })).toThrow(/collinear/);
  const free = { shape: "chain", vertices: { p0x: -96, p1x: -32, p2x: 32, p3x: 32 } };
  const box = { ...free, shape: "box" };
  const extended = appendColliderVertex(type, [box, free]);
  expect(extended).toEqual(appendColliderVertex(type, [free, box]));
  expect(extended).toMatchObject({ p2x: 32, p3x: 96, "slot-8": 96, "slot-9": 0 });
  expect(build({ shape: "chain", vertices: extended }).entities).toHaveLength(1);
  const changes = colliderShapeFields(type, chain, "polygon");
  expect(build({ ...chain, ...changes }).entities).toHaveLength(1);
  const live = (fields: object) =>
    Object.keys(fields).every((name) => !fieldWriteError(type, name, "step"));
  expect(live(changes)).toBe(false);
  const triangle = { shape: "loop", vertices: { a: 0, b: 0, c: 1, d: 0, e: 0, f: 1 } };
  expect(live(colliderShapeFields(type, triangle, "polygon"))).toBe(true);
  const reversed = { shape: "polygon", vertices: { a: 0, b: 0, c: 0, d: 1, e: 1, f: 0 } };
  const vertices = appendColliderVertex(type, [{ ...reversed, shape: "loop" }, reversed]);
  expect(vertices).toMatchObject(reversed.vertices);
  expect(build({ ...reversed, vertices }).entities).toHaveLength(1);
  expect(() => build({ shape: "loop", vertices: { p1x: 3, p2y: 2, p3x: 0 } })).toThrow(
    /different points/,
  );
  expect(() => build({ shape: "segment", vertices: { p0x: 12000, p1x: 12000.0001 } })).toThrow(
    /different points/,
  );
  expect(colliderShapeFields(type, { radius: 0 }, "circle")).toEqual({
    shape: "circle",
    radius: 8,
  });
  expect(colliderShapeFields(type, { halfHeight: 0, halfWidth: 13 }, "box")).toEqual({
    shape: "box",
    halfHeight: 8,
  });
});

test("collider vertex limits apply after sparse prefab overrides, including the chain's neighbours", () => {
  const registry = new ComponentRegistry({ names: { physics: ["world"] } }).use(
    transform,
    authoring,
  );
  const doc = (path: string, source: unknown) =>
    parseDocument(JSON.stringify(source), path, registry);
  const vertices = { p0x: -20, p1x: 0, p2x: 20, p3x: 40 };
  const documents = new Map([
    [
      "floor.prefab",
      doc("floor.prefab", {
        root: "edge",
        entities: { edge: { Transform2D: {}, Collider2D: { shape: "chain", vertices } } },
      }),
    ],
    [
      "level.scene",
      doc("level.scene", {
        entities: {
          floor: {
            prefab: "floor",
            overrides: { edge: { Collider2D: { vertices: { p3x: 60 } } } },
          },
          loop: { Transform2D: {}, Collider2D: { shape: "loop", vertices: { p1x: 2, p2y: 3 } } },
          line: { Transform2D: {}, Collider2D: { shape: "segment", vertices: { p1x: 10 } } },
        },
      }),
    ],
  ]);
  expect(buildScene("level.scene", { documents, registry }).entities).toHaveLength(3);
  documents.set(
    "level.scene",
    doc("level.scene", {
      entities: {
        floor: {
          prefab: "floor",
          overrides: { edge: { Collider2D: { vertices: { p3x: null } } } },
        },
      },
    }),
  );
  expect(resolveDocument(documents, registry, "level.scene").diagnostics).toMatchObject([
    {
      file: "level.scene",
      path: "/entities/floor/overrides/edge/Collider2D/vertices",
      severity: "error",
      message: expect.stringMatching(/chain.*4.*3/),
    },
  ]);
  expect(() => buildScene("level.scene", { documents, registry })).toThrow(/chain.*4.*3/);
});
