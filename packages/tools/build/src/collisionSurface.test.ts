import { expect, test } from "bun:test";
import { geometryCatalog3D } from "@takten/physics3d";
import { fixedOccurrences3D, physics3dAuthoring } from "@takten/physics3d/authoring";
import { ComponentRegistry, parseDocument, resolveDocument } from "@takten/scene";
import { authoring as transforms } from "@takten/transform/authoring";
import { affine3D } from "@takten/math";
import { DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from "three";
import { captureGeometry, restoreGeometry } from "./collision";
import { collisionSurface } from "./collisionSurface";

test("a hand-authored group keeps its local surfaces and placement when replacing a baked shape", () => {
  const turn = Math.SQRT1_2;
  const geometry = geometryCatalog3D([
    {
      name: "awning",
      kind: "compound",
      parts: [
        { shape: "box", x: 1, y: 0, z: 0, hx: 1, hy: 0.125, hz: 0.5, qz: turn, qw: turn },
        { shape: "cylinder", x: 4, y: 0, z: 0, radius: 0.25, halfHeight: 1.5, qx: turn, qw: turn },
      ],
    },
  ]);
  const base = new ComponentRegistry({ names: { physics3d: ["world"] } }).use(
    transforms,
    physics3dAuthoring(geometry),
  );
  const built = geometryCatalog3D([
    ...geometry.shapes,
    {
      kind: "trimesh",
      name: "a",
      recipe: "a",
      vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0],
      indices: [0, 1, 2],
    },
  ]);
  const captured = captureGeometry(
    {
      registry: base.withGeometry3D(physics3dAuthoring(built)),
      data: new Map([["a.collision.json", { name: "a" }]]),
    },
    geometry.fingerprint,
  );
  expect(captured!.baked.map((shape) => shape.recipe)).toEqual(["a"]);
  const registry = restoreGeometry(base, captured!);
  expect(registry.geometry3D!.fingerprint).toBe(built.fingerprint);
  const scene = "compound.scene";
  const entities = {
    root: { RigidBody3D: { type: "fixed" }, Transform3D: { x: 10 } },
    child: {
      parent: "root",
      Transform3D: { x: 1, qy: turn, qw: turn },
      Collider3D: { shape: "compound", geometry: "awning", x: 2, z: 1 },
    },
  };
  const source = parseDocument(JSON.stringify({ entities }), scene, registry);
  const resolved = resolveDocument(new Map([[scene, source]]), registry, scene);
  const [group] = fixedOccurrences3D(resolved.entities, registry);
  expect(group!.collider.geometry).toBe(1);
  const surface = collisionSurface(group!.collider, group!.geometry)!;
  const material = new MeshBasicMaterial({ side: DoubleSide });
  const mesh = new Mesh(surface, material);
  try {
    const positions = surface.getAttribute("position");
    for (let i = 0; i < positions.count; i++) {
      const pt = new Vector3().fromBufferAttribute(positions, i);
      affine3D.transformPoint(pt, group!.world, pt);
      positions.setXYZ(i, pt.x, pt.y, pt.z);
    }
    const cast = (z: number) =>
      new Raycaster(new Vector3(12, 3, z), new Vector3(0, -1, 0)).intersectObject(mesh);
    expect(cast(-3)[0]!.distance).toBeCloseTo(2, 4);
    expect(cast(-6)[0]!.distance).toBeCloseTo(2.75, 4);
    expect(cast(-4.5)).toEqual([]);
  } finally {
    material.dispose();
    surface.dispose();
  }
});
