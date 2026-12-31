import { expect, test } from "bun:test";
import { compileSpatialShaderSource } from "@takten/build";
import { affine3D } from "@takten/math";
import { SpatialLightingCapture, view3D } from "@takten/render";
import {
  Bone,
  Box3,
  BoxGeometry,
  DataTexture,
  Float32BufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  PointLight,
  Skeleton,
  SkinnedMesh,
  Vector3,
  WebGLRenderTarget,
} from "three";
import { CasterInputs, publishCoverage } from "./casterInputs";
import { bindFoliageMesh, landscapeSamples, restoreFoliageBounds, ViewPlants } from "./landscape";
import { CasterFrustum } from "./casters";
import { ShadowCache, ShadowFace } from "./casterCache";
import { ShadowLayout } from "./shadowAtlas";
import { casterFootprint } from "./casterFootprint";
import { createSurfaceGL } from "./deviceGL";
import { createSurfaceGPU } from "./deviceGPU";
import { defaultSurface, type Surface, Surfaces } from "./materials";
import { sampleView } from "./modelTextures";

const camera = new OrthographicCamera(-2, 2, 2, -2, 0.1, 9);
camera.position.z = 4;
camera.updateMatrixWorld();
const frustum = new CasterFrustum(camera).setFromProjectionMatrix(
  new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
);

function view(...meshes: Mesh[]) {
  const draws = meshes.map((root, index) => {
    root.castShadow = true;
    root.updateMatrixWorld(true);
    return { root, layer: 0, staticCaster: index === 0, surface: undefined };
  });
  const inputs = new CasterInputs();
  const face = new ShadowFace();
  return () => {
    inputs.collect(draws, camera, 128, 128);
    return face.select(inputs.members, frustum);
  };
}

test("point shadow counts owners across faces, model parts, instance batches and worlds", () => {
  const game = {};
  const walls = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 3);
  walls.userData = { world: game, entities: [12, 13, 12] };
  const parts = [
    walls,
    new Mesh(new BoxGeometry()),
    new Mesh(new BoxGeometry()),
    new Mesh(new BoxGeometry()),
  ];
  parts[1]!.userData = { world: game, entity: 12 };
  parts[2]!.userData = { world: {}, entity: 12 };
  parts[3]!.userData = { world: game, entity: 14 };
  const draws = parts.map((root, index) => {
    root.frustumCulled = false;
    root.castShadow = true;
    return { root, layer: 0, staticCaster: index !== 3, surface: undefined };
  });
  const light = new PointLight();
  const cache = new ShadowCache();
  const shot = view3D({
    pose: affine3D.identity(),
    viewport: { x: 0, y: 0, width: 20, height: 20 },
    clearColor: 0,
    projection: { kind: "orthographic", near: 0.1, far: 10, height: 2 },
  });
  const capture = new SpatialLightingCapture(shot, undefined, 20, 20, {});
  cache.begin();
  const layout = new ShadowLayout();
  layout.begin("high", 4096);
  const tiles = layout.allocate(512, 6)!;
  cache.select(
    [{ light, domain: 0, entity: 19, tiles }],
    layout,
    draws,
    camera,
    20,
    20,
    false,
    capture,
  );
  const info = { render: { drawCalls: 0, triangles: 0 } };
  cache.render({
    info,
    capabilities: { reversedDepthBuffer: false },
    getRenderTarget: () => null,
    getActiveCubeFace: () => 0,
    getActiveMipmapLevel: () => 0,
    setRenderTarget() {},
    clearDepth() {},
    render() {
      info.render.drawCalls++;
    },
  } as never);
  expect(capture.report.shadows[0]).toMatchObject({
    faces: 6,
    draws: 6,
    staticCasters: 3,
    dynamicCasters: 1,
  });
  cache.dispose();
  light.dispose();
});

test("only wind or contact reaching a plant invalidates a held shadow", () => {
  const geometry = new BoxGeometry();
  const mesh = new InstancedMesh(geometry, new MeshStandardMaterial(), 2);
  mesh.userData.sourceGeometry = geometry;
  const profile = {
    slot: "",
    key: "plant",
    padding: 0.5,
    motion: new Float32Array([0, 1, 0.2, 0.2]),
    mask: new Float32Array([-1, 0, 0, 0]),
  };
  bindFoliageMesh(mesh, profile);
  const radius = mesh.boundingSphere!.radius;
  expect(radius).toBeCloseTo(geometry.boundingSphere!.radius + profile.padding);
  restoreFoliageBounds(mesh);
  bindFoliageMesh(mesh, profile);
  expect(mesh.boundingSphere!.radius).toBe(radius);
  const plants = new ViewPlants();
  const shot = view3D({
    pose: affine3D.identity(),
    viewport: { x: 0, y: 0, width: 128, height: 128 },
    clearColor: 0,
    projection: { kind: "orthographic", near: 0.1, far: 9, height: 4 },
  });
  const draw = view(new Mesh(new BoxGeometry()), mesh);
  const bend = new Uint8Array(256 * 256 * 2).fill(128);
  function sample(time: number, revision: number, x: number) {
    plants.view(shot, {
      wind: new Float32Array([1, 0, 1, time]),
      originX: -24,
      originZ: -24,
      bend,
      revision,
      bounds: { minX: x, maxX: x + 1, minZ: 0, maxZ: 1, firstRow: 127, endRow: 135 },
    });
    plants.field();
    if (!landscapeSamples.has(mesh.material))
      landscapeSamples.set(mesh.material, { foliage: plants.bind(profile, false) });
    return draw();
  }
  expect(sample(2, 1, 15)).toBe("static");
  expect(sample(2, 2, 16)).toBe("reuse");
  expect(sample(3, 2, 16)).toBe("dynamic");
  expect(sample(3, 3, 0)).toBe("dynamic");
  expect(sample(3, 3, 0)).toBe("reuse");
  expect(sample(3, 4, 0)).toBe("dynamic");
  bindFoliageMesh(mesh);
  expect(mesh.boundingSphere!.radius).toBeCloseTo(geometry.boundingSphere!.radius);
  plants.dispose();
});

test("a face holds static depth, removes departed shadows and reacts to masking and demolition", () => {
  const map = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  const wall = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ map, alphaTest: 0.5 }));
  const actor = new Mesh(new BoxGeometry());
  const sample = view(wall, actor);
  expect(sample()).toBe("static");
  expect(sample()).toBe("reuse");
  actor.position.x = 1;
  actor.updateMatrixWorld();
  expect(sample()).toBe("dynamic");
  actor.visible = false;
  expect(sample()).toBe("dynamic");
  expect(sample()).toBe("reuse");
  map.needsUpdate = true;
  expect(sample()).toBe("static");
  wall.visible = false;
  expect(sample()).toBe("static");
  expect(sample()).toBe("reuse");
  actor.visible = true;
  expect(sample()).toBe("dynamic");
});

test("a mask through a separate sampler follows the image owner's published pixels", () => {
  const target = new WebGLRenderTarget(4, 4);
  const map = sampleView(target.texture);
  const panel = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ map, alphaTest: 0.5 }));
  const sample = view(panel);
  publishCoverage(target.texture, false);
  expect(sample()).toBe("static");
  expect(sample()).toBe("reuse");
  publishCoverage(target.texture, false);
  expect(sample()).toBe("static");
  expect(sample()).toBe("reuse");
  // Another view can refresh the same atlas region while this caster is hidden.
  publishCoverage(target.texture, true);
  publishCoverage(target.texture, false);
  expect(sample()).toBe("static");
  expect(sample()).toBe("reuse");
  publishCoverage(target.texture, true);
  expect(sample()).toBe("static");
  expect(sample()).toBe("dynamic");
  map.dispose();
  target.dispose();
});

test("an instanced wall and a stationary character root track different deformation inputs", () => {
  const wall = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 2);
  const actor = new SkinnedMesh(new BoxGeometry(), new MeshStandardMaterial());
  const bone = new Bone();
  actor.bind(new Skeleton([bone]));
  actor.frustumCulled = false;
  const sample = view(wall, actor);
  expect(sample()).toBe("static");
  expect(sample()).toBe("reuse");
  bone.position.x = 0.2;
  bone.updateMatrixWorld();
  expect(sample()).toBe("dynamic");
  wall.setMatrixAt(1, new Matrix4().makeTranslation(0.25, 0, 0));
  wall.instanceMatrix.needsUpdate = true;
  expect(sample()).toBe("static");
  expect(sample()).toBe("reuse");
  wall.count = 1;
  expect(sample()).toBe("static");
});

test("vertex alpha, morph weights and base influence invalidate a masked caster", () => {
  const geometry = new BoxGeometry();
  const count = geometry.getAttribute("position").count;
  const colors = new Float32BufferAttribute(new Float32Array(count * 4).fill(1), 4);
  const morph = new Float32BufferAttribute(new Float32Array(count * 4), 4);
  geometry.setAttribute("color", colors);
  geometry.morphAttributes.color = [morph];
  geometry.morphTargetsRelative = true;
  const panel = new Mesh(
    geometry,
    new MeshStandardMaterial({ vertexColors: true, alphaTest: 0.5 }),
  );
  const sample = view(panel);
  expect(sample()).toBe("static");
  expect(sample()).toBe("reuse");
  colors.setW(0, 0);
  colors.needsUpdate = true;
  expect(sample()).toBe("static");
  panel.morphTargetInfluences![0] = 1;
  expect(sample()).toBe("static");
  expect(sample()).toBe("reuse");
  geometry.morphTargetsRelative = false;
  expect(sample()).toBe("static");
  expect(sample()).toBe("reuse");
});

for (const [backend, createProgram] of [
  ["WebGL2", createSurfaceGL],
  ["WebGPU", createSurfaceGPU],
] as const) {
  test(backend + " tracks surfaceTint only when the program can change shadow coverage", () => {
    const surfaces = new Surfaces(
      {
        createProgram,
        sample() {
          throw new Error("unexpected texture");
        },
      },
      () => undefined,
    );
    const geometry = new BoxGeometry();
    const count = geometry.getAttribute("position").count;
    const root = new Mesh(geometry);
    root.castShadow = true;
    const inputs = new CasterInputs();
    const face = new ShadowFace();
    function program(
      body: string,
      alphaMode: Surface["alphaMode"] = "opaque",
      vertexColors = true,
    ) {
      const shader = compileSpatialShaderSource(
        `// @spatial opaque
fn effect(uv: vec2<f32>) -> vec4<f32> { ${body} }`,
        "tint.shader.wgsl",
      );
      const sample = { shader, values: { time: 0, uniforms: {} } };
      const data = { ...defaultSurface, alphaMode };
      return (color: number) => {
        surfaces.beginView();
        const surface = surfaces.program(
          sample,
          "mesh",
          color,
          1,
          0,
          "straight",
          data,
          vertexColors,
        );
        root.material = surface.material;
        expect(surfaces.bind(surface)).toBe(true);
        inputs.collect([{ root, layer: 0, surface }], camera, 128, 128);
        surfaces.endFrame();
        return face.select(inputs.members, frustum);
      };
    }
    const cut = "if (surfaceTint.r < 0.5) { discard; } return vec4<f32>(surfaceTint, 1.0);";
    const discard = program(cut);
    const unpainted = program(cut, "opaque", false);
    const mask = program("return vec4<f32>(surfaceTint, surfaceTint.g);", "mask");
    const paint = program("return vec4<f32>(surfaceTint, 1.0);");
    const slats = program("if (uv.y < 0.5) { discard; } return vec4<f32>(1.0);");
    const glass = program("if (surfaceTint.r < 0.5) { discard; } return source(uv);", "blend");
    for (const size of [3, 4]) {
      const colors = new Float32BufferAttribute(new Float32Array(count * size).fill(1), size);
      geometry.setAttribute("color", colors);
      expect(discard(0xff0000)).toBe("dynamic");
      expect(discard(0xff0000)).toBe("reuse");
      expect(discard(0)).toBe("dynamic");
      expect(discard(0xff0000)).toBe("dynamic");
      colors.setX(0, 0);
      colors.needsUpdate = true;
      expect(discard(0xff0000)).toBe("dynamic");
      expect(discard(0xff0000)).toBe("reuse");

      unpainted(0xff0000);
      colors.setX(0, 1);
      colors.needsUpdate = true;
      expect(unpainted(0xff0000)).toBe("reuse");

      mask(0x00ff00);
      expect(mask(0)).toBe("dynamic");
      expect(mask(0x00ff00)).toBe("dynamic");
      colors.setY(0, 0);
      colors.needsUpdate = true;
      expect(mask(0x00ff00)).toBe("dynamic");

      // A shader sampling the scene also stays out of the shadow pass.
      for (const draw of [paint, slats, glass]) {
        draw(0xffffff);
        expect(draw(0x0000ff)).toBe("reuse");
        colors.setZ(0, 1 - colors.getZ(0));
        colors.needsUpdate = true;
        expect(draw(0x0000ff)).toBe("reuse");
      }
    }
    surfaces.dispose();
    geometry.dispose();
  });
}

test("programmable shadows follow only coverage inputs, including discard, view and image changes", () => {
  const authored = {
    name: "slats",
    sourceFile: "slats.shader.wgsl",
    sourceHash: "slats",
    lighting: "pbr",
    reads: ["map"],
    fragment: "precision highp float;",
    uniforms: { gap: "float" },
    spatial: { stage: "opaque", uv: true, map: true, normal: false, depth: false, color: false },
  } as const;
  const spatial = { ...authored.spatial, discards: false, viewDependent: false };
  const program = createSurfaceGL({ ...authored, spatial });
  const root = new Mesh(new BoxGeometry(), program.material);
  root.castShadow = true;
  const map = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  const values = { time: 0, uniforms: { gap: 0.2 } };
  const surface = { program, material: program.material, values, handles: [1], map };
  const draws = [{ root, layer: 0, staticCaster: true, surface }];
  const inputs = new CasterInputs();
  const face = new ShadowFace();
  const eye = camera.clone();
  const sample = () => {
    program.update(values, map);
    inputs.collect(draws, eye, 256, 128);
    return face.select(inputs.members, frustum);
  };
  expect(sample()).toBe("static");
  values.time++;
  eye.translateX(0.3);
  eye.updateMatrixWorld();
  expect(sample()).toBe("reuse");
  spatial.discards = true;
  expect(sample()).toBe("static");
  expect(sample()).toBe("reuse");
  values.uniforms.gap = 0;
  expect(sample()).toBe("dynamic");
  expect(sample()).toBe("reuse");
  map.needsUpdate = true;
  expect(sample()).toBe("dynamic");
  eye.translateX(0.2);
  eye.updateMatrixWorld();
  expect(sample()).toBe("reuse");
  spatial.viewDependent = true;
  expect(sample()).toBe("dynamic");
  expect(sample()).toBe("reuse");
  eye.translateX(-0.5);
  eye.updateMatrixWorld();
  expect(sample()).toBe("dynamic");
  program.material.dispose();
  map.dispose();
});

test("a narrow spot restores the rounded instance silhouette at distant world origins", () => {
  const eye = new PerspectiveCamera((360 / Math.PI) * 0.0001, 1, 0.1, 7);
  eye.position.set(256.00001, 0, 3);
  eye.updateMatrixWorld();
  const mesh = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 2);
  mesh.userData.sourceGeometry = mesh.geometry;
  const matrix = new Matrix4().makeScale(0.0001, 0.0001, 0.0001);
  mesh.setMatrixAt(0, matrix.setPosition(eye.position.x, 0, 0));
  mesh.setMatrixAt(1, matrix.setPosition(eye.position.x, 0.0001, 0));
  const pixels = new Box3();
  casterFootprint(pixels, [{ mesh, root: mesh, revision: 1, stationary: false }], eye, 1024);
  // project_vertex rounds the instance product and uploads modelView as float32.
  mesh.getMatrixAt(0, matrix);
  const right = Math.fround(matrix.elements[12] + matrix.elements[0] * 0.5);
  const raster = new Vector3(right - Math.fround(eye.position.x), 0, -3);
  raster.applyMatrix4(eye.projectionMatrix);
  expect(pixels.max.x).toBeGreaterThanOrEqual((1 + raster.x) * 512);
});

test("depth restoration covers rotated instances and near-plane crossings without copying the entire face", () => {
  const camera = new PerspectiveCamera(90, 1, 0.1, 10);
  const batch = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 3);
  batch.userData.sourceGeometry = batch.geometry;
  batch.setMatrixAt(0, new Matrix4().makeRotationY(0.8).setPosition(-1, 0, -4));
  batch.setMatrixAt(1, new Matrix4().makeRotationZ(0.4).setPosition(1, 0.2, -6));
  batch.setMatrixAt(2, new Matrix4().makeTranslation(3, 4, 1));
  batch.castShadow = true;
  const inputs = new CasterInputs();
  inputs.collect([{ root: batch, layer: 0, surface: undefined }], camera, 1024, 1024);
  const bounds = new Box3();
  const project = () => casterFootprint(bounds, inputs.members, camera, 1024);
  project();
  expect(bounds.max.x - bounds.min.x).toBeLessThan(512);
  expect(bounds.max.y - bounds.min.y).toBeLessThan(256);
  const matrix = new Matrix4();
  for (const index of [0, 1]) {
    batch.getMatrixAt(index, matrix);
    const vertices = batch.geometry.getAttribute("position");
    for (let i = 0; i < vertices.count; i++) {
      const p = new Vector3().fromBufferAttribute(vertices, i).applyMatrix4(matrix).project(camera);
      expect(bounds.containsPoint(new Vector3((p.x + 1) * 512, (p.y + 1) * 512, 0))).toBe(true);
    }
  }
  batch.setMatrixAt(2, new Matrix4().makeTranslation(0, 0, -0.1));
  project();
  expect([bounds.min.x, bounds.min.y, bounds.max.x, bounds.max.y]).toEqual([0, 0, 1024, 1024]);
});
