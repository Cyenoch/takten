import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import { view3D } from "@takten/render";
import {
  type Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Scene,
  ShaderLib,
  type UniformsGroup,
  type WebGLRenderer,
} from "three";
import { Decals } from "./decals";
import { indoorRows } from "./indoor";
import { ViewMaterials } from "./viewMaterials";

const view = view3D({
  viewport: { x: 0, y: 0, width: 128, height: 64 },
  clearColor: 0,
  pose: affine3D.identity(),
  projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
});

function roomBlock(material: Material & { uniformsGroups?: UniformsGroup[] }) {
  const shader = { ...ShaderLib.physical, uniforms: { ...ShaderLib.physical.uniforms } };
  material.onBeforeCompile(
    shader as Parameters<Material["onBeforeCompile"]>[0],
    {} as WebGLRenderer,
  );
  expect(shader.uniforms.tkRooms).toBeUndefined();
  const declaration = /layout\(std140\) uniform (\w+)\s*\{\s*highp vec4 tkRooms\[(\d+)\]/.exec(
    shader.fragmentShader,
  );
  expect(declaration?.[2]).toBe(String(indoorRows));
  const block = material.uniformsGroups?.find((group) => group.name === declaration?.[1]);
  expect(block).toBeDefined();
  return block!;
}

function receivers(variants: ViewMaterials) {
  const unlit = new MeshBasicMaterial();
  const root = new Mesh(undefined, [new MeshStandardMaterial(), new MeshPhysicalMaterial(), unlit]);
  variants.indoor.enabled = true;
  variants.apply(
    [{ root, layer: 0, surface: undefined }],
    view,
    undefined,
    new Decals(),
    new Matrix4(),
    128,
    64,
    () => undefined,
    () => true,
    { remainingFragmentSlots: () => 0 },
    new Scene(),
    0,
  );
  expect(root.material[2]).toBe(unlit);
  const block = roomBlock(root.material[0]!);
  expect(roomBlock(root.material[1]!)).toBe(block);
  return block;
}

test("lit WebGL receivers share one full room block per scene without spending default uniforms", () => {
  const displayed = new ViewMaterials();
  const staged = new ViewMaterials();
  const block = receivers(displayed);
  const warm = receivers(staged);
  expect(warm).not.toBe(block);
  expect(block.uniforms).toHaveLength(1);
  const data = block.uniforms[0]!;
  if (Array.isArray(data)) throw new Error("expected one packed room table");
  expect(data.value).toBe(displayed.indoor.table);
  expect(data.value.byteLength).toBe(1680);
  let disposed = 0;
  block.addEventListener("dispose", () => disposed++);
  staged.dispose();
  displayed.begin();
  expect(receivers(displayed)).toBe(block);
  expect(disposed).toBe(0);
  displayed.dispose();
  expect(disposed).toBe(1);
  expect(receivers(displayed)).not.toBe(block);
  displayed.dispose();
});
