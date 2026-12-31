import { heapStats } from "bun:jsc";
import { expect, test } from "bun:test";
import { createWorld } from "@takten/ecs";
import { BlendMode } from "@takten/render";
import {
  Color,
  Frustum,
  Group,
  Matrix4,
  MeshBasicMaterial,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  type Mesh,
  type WebGLRenderer,
} from "three";
import { setBlend } from "./blend";
import { Instances, type Drawable } from "./instances";
import { ParticleBatch } from "./particleBatch";

test("200 blended particles reuse their sort and upload storage in all three camera paths", () => {
  const game = createWorld();
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 4;
  camera.updateMatrixWorld();
  const matrix = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const frustum = new Frustum().setFromProjectionMatrix(matrix);
  const original = new Map<Mesh, number>();
  const spans: Drawable[] = [];
  const geometry = new PlaneGeometry();
  const count = 200;
  const color = new Color();
  const particles = { count, worldPosition: () => camera.position, value: () => 0 };
  const visible = () => true;
  for (const mode of ["sorted", "wboit", "add"] as const) {
    const instances = new Instances(scene);
    const material = new MeshBasicMaterial();
    setBlend(material, mode === "add" ? BlendMode.Add : BlendMode.Normal);
    const surface = { layout: "smoke", material, handles: [], view: 0, ready: true };
    const batch = new ParticleBatch(
      { kind: "billboard", blend: mode === "add" ? "add" : "normal", particles },
      scene,
      geometry,
      surface,
      () => {},
    );
    batch.begin(surface, count);
    const mesh = batch.root;
    const draws = [batch];
    for (let i = 0; i < count; i++)
      batch.set(i, matrix.makeTranslation(0, 0, ((i * 137) % count) / count), color, 0.5);
    const submit = () => {
      batch.begin(surface, count);
      mesh.visible = true;
      instances.transparent(
        draws,
        camera,
        game,
        original,
        visible,
        frustum,
        spans,
        1,
        mode === "wboit",
      );
    };
    submit();
    // A completed first submission switches subsequent uploads to the visible prefix.
    mesh.onAfterRender({} as WebGLRenderer, scene, camera, mesh.geometry, material, new Group());
    for (let i = 0; i < 2000; i++) submit();
    Bun.gc(true);
    const control = heapStats().objectTypeCounts;
    const before = heapStats().objectTypeCounts;
    for (let i = 0; i < 4096; i++) submit();
    const after = heapStats().objectTypeCounts;
    for (const type of [
      "Object",
      "Array",
      "Function",
      "JSLexicalEnvironment",
      "ArrayBuffer",
      "Float32Array",
      "Float64Array",
      "Uint32Array",
    ]) {
      // Subtract the profiler's own fixed objects. Allow VM bookkeeping, but no per-view growth.
      const overhead = (before[type] ?? 0) - (control[type] ?? 0);
      const growth = (after[type] ?? 0) - (before[type] ?? 0);
      expect(growth - overhead, mode + " " + type).toBeLessThan(64);
    }
    expect(mesh.count).toBe(count);
    mesh.getMatrixAt(count - 1, matrix);
    expect(matrix.elements[14]).toBeCloseTo(mode === "sorted" ? 0.995 : 0.315);
    expect(mesh.instanceMatrix.updateRanges).toEqual([{ start: 0, count: count * 16 }]);
    batch.dispose();
    instances.dispose();
    material.dispose();
  }
  geometry.dispose();
  camera.dispose();
  scene.dispose();
  game.dispose();
});
