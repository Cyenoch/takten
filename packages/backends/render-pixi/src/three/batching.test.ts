import { expect, test } from "bun:test";
import { PhysicalResourceLedger, type BatchStats } from "@takten/render";
import type { EntityId } from "@takten/ecs";
import {
  InstancedMesh,
  Matrix3,
  Matrix4,
  Vector3,
  Vector4,
  Bone,
  FloatType,
  HalfFloatType,
  Skeleton,
  SkinnedMesh,
  BatchedMesh,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Mesh,
  MeshStandardMaterial,
  Scene,
} from "three";
import { Instances, type Drawable } from "./instances";
import { measureScene } from "./measure";
import { crowds } from "./crowd";

test("distinct static props share storage, grow once, shrink after 120 frames and release their ledger entries", () => {
  const scene = new Scene();
  const ledger = new PhysicalResourceLedger();
  const instances = new Instances(scene, ledger);
  const material = new MeshStandardMaterial();
  const props = Array.from({ length: 5 }, (_, i) => {
    const mesh = new Mesh(new BoxGeometry(i + 1), material);
    mesh.position.x = i + 1;
    mesh.updateMatrixWorld();
    return mesh;
  });
  let frame = 0;
  function draw(count: number) {
    instances.beginFrame(++frame);
    for (const [i, root] of props.slice(0, count).entries()) {
      root.layers.set(0);
      instances.add((i + 1) as EntityId, {
        root,
        layer: 0,
        surface: undefined,
        staticGeometry: true,
      });
    }
    const draws: Drawable[] = [];
    instances.finish(draws, () => {});
    const stats: BatchStats[] = [];
    instances.report(stats);
    expect(draws).toHaveLength(1);
    expect(stats).toHaveLength(1);
    return stats[0]!;
  }
  expect(draw(4)).toMatchObject({ instances: 4, capacity: 4, reallocations: 0 });
  const bytes = measureScene(scene, []).batchBytes;
  expect(bytes).toBeGreaterThan(0);
  expect(ledger.snapshot().buffers.estimatedBytes).toBe(bytes);
  expect(draw(5)).toMatchObject({ instances: 5, capacity: 8, reallocations: 1 });
  for (let i = 0; i < 119; i++) expect(draw(4).capacity).toBe(8);
  expect(draw(4)).toMatchObject({ instances: 4, capacity: 4, reallocations: 2 });
  expect(measureScene(scene, []).batchBytes).toBe(bytes);
  instances.dispose();
  expect(ledger.snapshot().buffers.live).toBe(0);
  expect(scene.children).toHaveLength(0);
});

for (const mode of ["webgpu", "multiDraw"] as const) {
  for (const [label, count, vertices, indices] of [
    ["vertices", 3, 25000, 3],
    ["indices", 3, 3, 120000],
    ["instances", 1025, 3, 3],
  ] as const) {
    test(mode + " splits by " + label + " and charges only the submitted physical layout", () => {
      const scene = new Scene();
      const ledger = new PhysicalResourceLedger();
      const instances = new Instances(scene, ledger);
      const material = new MeshStandardMaterial();
      instances.beginFrame(0);
      for (let i = 0; i < count; i++) {
        const geometry = new BufferGeometry();
        const xyz = new Float32Array(vertices * 3);
        xyz.set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
        geometry.setAttribute("position", new BufferAttribute(xyz, 3));
        const order = new Uint16Array(indices);
        order.set([0, 1, 2]);
        geometry.setIndex(new BufferAttribute(order, 1));
        const root = new Mesh(geometry, material);
        instances.add((i + 1) as EntityId, {
          root,
          layer: 0,
          surface: undefined,
          staticGeometry: true,
        });
      }
      const draws: Drawable[] = [];
      instances.finish(draws, () => {}, mode);
      expect(draws).toHaveLength(2);
      expect(draws.map((d) => d.members?.length)).toEqual([count - 1, 1]);
      expect(draws.flatMap((d) => d.members!.map((m) => m.entity))).toEqual(
        Array.from({ length: count }, (_, i) => (i + 1) as EntityId),
      );
      for (const { root } of draws) {
        if (mode === "multiDraw") {
          expect(root).toBeInstanceOf(BatchedMesh);
          expect((root as BatchedMesh).perObjectFrustumCulled).toBe(true);
        }
      }
      const bytes = measureScene(scene, [], [], undefined, mode === "webgpu");
      expect(ledger.snapshot().buffers.estimatedBytes).toBe(bytes.geometryBytes);
      expect(ledger.snapshot().textures.estimatedBytes).toBe(bytes.textureBytes);
      expect(bytes.batchBytes).toBe(bytes.geometryBytes + bytes.textureBytes);
      instances.dispose();
      expect(ledger.snapshot().textures.live).toBe(0);
      expect(ledger.snapshot().buffers.live).toBe(0);
    });
  }
}

function skins(
  count: number,
  maxTextureSize: number,
  type?: typeof FloatType | typeof HalfFloatType,
) {
  const scene = new Scene();
  const ledger = new PhysicalResourceLedger();
  const instances = new Instances(scene, ledger, type && { maxTextureSize, type });
  const material = new MeshStandardMaterial();
  const geometry = new BoxGeometry();
  const length = geometry.getAttribute("position").count;
  const weights = new Float32Array(length * 4);
  for (let v = 0; v < length; v++) weights[4 * v] = 1;
  geometry.setAttribute("skinIndex", new BufferAttribute(new Uint16Array(length * 4), 4));
  geometry.setAttribute("skinWeight", new BufferAttribute(weights, 4));
  instances.beginFrame(1);
  for (let i = 0; i < count; i++) {
    const mesh = new SkinnedMesh(geometry, material);
    const bone = new Bone();
    mesh.add(bone);
    mesh.bind(new Skeleton([bone]));
    bone.position.x = i;
    mesh.updateMatrixWorld(true);
    mesh.computeBoundingSphere();
    instances.add((i + 1) as EntityId, { root: mesh, layer: 0, surface: undefined });
  }
  const draws: Drawable[] = [];
  instances.finish(draws, () => {});
  for (const draw of draws) draw.root.visible = true;
  const stats: BatchStats[] = [];
  instances.report(stats);
  return { instances, draws, stats, ledger, scene };
}

test("a 17-actor skin exceeds the palette height twice and preserves the final row", () => {
  for (const type of [FloatType, HalfFloatType] as const) {
    const { instances, draws, stats, ledger, scene } = skins(17, 8, type);
    expect(stats.map((b) => b.instances)).toEqual([8, 8, 1]);
    expect(stats.map((b) => b.capacity)).toEqual([8, 8, 1]);
    expect(draws.flatMap((d) => d.members?.map((m) => Number(m.entity)))).toEqual(
      Array.from({ length: 17 }, (_, i) => i + 1),
    );
    const expected = 17 * 16 * (type === FloatType ? 4 : 2);
    expect(ledger.snapshot().textures.estimatedBytes).toBe(expected);
    expect(measureScene(scene, []).textureBytes).toBe(expected);
    expect(measureScene(scene, []).batchBytes).toBe(
      expected + ledger.snapshot().buffers.estimatedBytes,
    );
    instances.dispose();
    expect(ledger.snapshot().textures.live).toBe(0);
    expect(ledger.snapshot().buffers.live).toBe(0);
  }
});

test("missing vertex fetch or an over-wide palette keeps the individual actor path", () => {
  for (const { instances, draws, stats, ledger } of [skins(3, 16), skins(3, 3, FloatType)]) {
    expect(draws.every((d) => d.root instanceof SkinnedMesh)).toBe(true);
    expect(stats.map((b) => b.fallback)).toEqual(["skinning", "skinning", "skinning"]);
    expect(ledger.snapshot().textures.live).toBe(0);
    instances.dispose();
  }
});

test("the submitted palette and instance transforms reproduce a two-joint skin in world space", () => {
  const scene = new Scene();
  const instances = new Instances(scene, undefined, { maxTextureSize: 2048, type: FloatType });
  const material = new MeshStandardMaterial();
  const geometry = new BoxGeometry(2, 3, 1);
  const positions = geometry.getAttribute("position");
  const normals = geometry.getAttribute("normal");
  const joints = new BufferAttribute(new Uint16Array(positions.count * 4), 4);
  const weights = new BufferAttribute(new Float32Array(positions.count * 4), 4);
  for (let i = 0; i < positions.count; i++) {
    joints.setXYZW(i, 0, 1, 0, 0);
    const t = (i % 5) * 0.25;
    weights.setXYZW(i, t, 1 - t, 0, 0);
  }
  geometry.setAttribute("skinIndex", joints);
  geometry.setAttribute("skinWeight", weights);
  instances.beginFrame(1);
  const skins = Array.from({ length: 32 }, (_, i) => {
    const skin = new SkinnedMesh(geometry, material);
    const hip = new Bone();
    const foot = new Bone();
    hip.add(foot);
    foot.position.y = -1;
    skin.add(hip);
    skin.position.set(2, 3, -1);
    skin.rotation.z = 0.2;
    skin.updateMatrixWorld(true);
    skin.bind(new Skeleton([hip, foot]));
    skin.position.set(i - 8, i / 4, i / 3);
    skin.rotation.y = 0.3 * i;
    skin.scale.set(1.2, 0.8, 1.4);
    hip.rotation.z = i * 0.01;
    foot.rotation.x = i * 0.2;
    skin.updateMatrixWorld(true);
    instances.add((i + 1) as EntityId, { root: skin, layer: 0, surface: undefined });
    return skin;
  });
  const draws: Drawable[] = [];
  instances.finish(draws, () => {});
  expect(draws).toHaveLength(1);
  const mesh = draws[0]!.root as InstancedMesh;
  const crowd = crowds.get(mesh)!;
  const texture = crowd.texture;
  expect([texture.width, texture.height]).toEqual([8, 32]);
  const values = texture.image.data as Float32Array;
  let maxPosition = 0,
    maxNormal = 0;
  for (const [i, skin] of skins.entries()) {
    const instance = new Matrix4();
    mesh.getMatrixAt(i, instance);
    instance.premultiply(mesh.matrixWorld);
    const worldNormal = new Matrix3().getNormalMatrix(instance);
    const originalNormal = new Matrix3().getNormalMatrix(skin.matrixWorld);
    const inverse = new Matrix4();
    for (let row = 0; row < 3; row++) {
      const input = mesh.geometry.getAttribute("tkBind" + row);
      for (let col = 0; col < 4; col++)
        inverse.elements[col * 4 + row] = input.getComponent(i, col);
    }
    const row = mesh.geometry.getAttribute("tkSkinRow").getX(i);
    for (let v = 0; v < positions.count; v++) {
      const vertex = new Vector4().copy(new Vector3().fromBufferAttribute(positions, v));
      const normal = new Vector4().copy(new Vector3().fromBufferAttribute(normals, v));
      normal.w = 0;
      const posed = new Vector4(0, 0, 0, 0);
      const direction = new Vector4(0, 0, 0, 0);
      for (let slot = 0; slot < 4; slot++) {
        const column = joints.getComponent(v, slot) * 4;
        const bone = new Matrix4().fromArray(values, (row * texture.width + column) * 4);
        const weight = weights.getComponent(v, slot);
        posed.addScaledVector(vertex.clone().applyMatrix4(bone), weight);
        direction.addScaledVector(normal.clone().applyMatrix4(bone), weight);
      }
      const actual = new Vector3().copy(posed.applyMatrix4(inverse)).applyMatrix4(instance);
      const expected = new Vector3();
      skin.getVertexAttribute("position", v, expected);
      maxPosition = Math.max(
        maxPosition,
        actual.distanceTo(expected.applyMatrix4(skin.matrixWorld)),
      );
      actual.copy(direction.applyMatrix4(inverse)).applyNormalMatrix(worldNormal);
      skin.getVertexAttribute("normal", v, expected);
      maxNormal = Math.max(
        maxNormal,
        actual.distanceTo(expected.applyNormalMatrix(originalNormal)),
      );
    }
  }
  expect(maxPosition).toBeLessThan(1e-4);
  expect(maxNormal).toBeLessThan(1e-4);
  instances.dispose();
});

test("late diagnostics price existing pools once and report a single geometry that exceeds the capacity", () => {
  const ledger = new PhysicalResourceLedger();
  ledger.tracking = false;
  const scene = new Scene();
  const material = new MeshStandardMaterial();
  const instances = new Instances(scene, ledger);
  instances.beginFrame(1);
  const props = [new BoxGeometry(1), new BoxGeometry(2), new BoxGeometry(3)];
  props[2]!.setIndex(new BufferAttribute(new Uint16Array(262146), 1));
  for (const [i, geometry] of props.entries()) {
    const root = new Mesh(geometry, material);
    root.userData.entity = i + 1;
    instances.add((i + 1) as EntityId, {
      root,
      layer: 0,
      surface: undefined,
      staticGeometry: true,
    });
  }
  const draws: Drawable[] = [];
  instances.finish(draws, () => {}, "webgpu");
  expect(draws).toHaveLength(2);
  for (const draw of draws) draw.root.visible = true;
  expect(ledger.snapshot().buffers.live).toBe(0);
  ledger.tracking = true;
  instances.backfillResources();
  instances.backfillResources();
  expect(ledger.snapshot().buffers.live).toBe(1);
  expect(ledger.snapshot().buffers.estimatedBytes).toBe(measureScene(scene, []).batchBytes);
  const stats: BatchStats[] = [];
  instances.report(stats);
  expect(stats.find((row) => row.fallback)).toMatchObject({
    key: "3",
    instances: 1,
    fallback: "geometry capacity",
  });
  instances.dispose();
  expect(ledger.snapshot().buffers.live).toBe(0);
});
