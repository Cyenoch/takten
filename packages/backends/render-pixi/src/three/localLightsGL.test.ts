import { afterEach, expect, test } from "bun:test";
import { LightProbeView3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import {
  lightingCandidates,
  MAX_GLOBAL_SHADER_PARAMS_BYTES,
  PhysicalResourceLedger,
  SpatialLightingCapture,
  view3D,
} from "@takten/render";
import {
  Group,
  Line,
  Matrix3,
  Mesh,
  MeshLambertMaterial,
  MeshPhongMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  MeshToonMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  PointLight,
  Scene,
  ShaderLib,
  ShaderMaterial,
  ShadowMaterial,
  SpotLight,
  Texture,
  UniformsGroup,
  type Camera,
  type Material,
  type WebGLRenderer,
} from "three";
import { Atmosphere } from "./atmosphere";
import { createSurfaceGL } from "./deviceGL";
import { setLightingView } from "./lightingView";
import { LocalLightBuffers } from "./localLightsGL";
import { skyRotation } from "./sky";
import { surfaceGL } from "./visibilityGL";

const renderer = { info: { render: { frame: 0 } } } as WebGLRenderer;
afterEach(() => LocalLightBuffers.for(renderer).dispose());

const view = view3D({
  viewport: { x: 0, y: 0, width: 32, height: 32 },
  clearColor: 0,
  pose: affine3D.identity(),
  projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
});

function setup() {
  const sky = new Atmosphere(new Map());
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const point = new PointLight(0xff0000, 3, 10);
  point.position.set(1, 2, 3);
  const wall = new Mesh(undefined, new MeshStandardMaterial());
  scene.add(point, wall);
  const update = () => sky.bind(scene, view, undefined, 0, true);
  update();
  return { sky, scene, camera, point, wall, update };
}

function lightBuffer(scene: Scene, camera: Camera, material: Material) {
  const mesh = new Mesh(undefined, material);
  material.onBeforeRender(renderer, scene, camera, mesh.geometry, mesh, new Group());
  const groups = (material as Material & { uniformsGroups: UniformsGroup[] }).uniformsGroups;
  const block = groups.find((group) => group.name === "TkLocalLights")!;
  const uniform = block.uniforms[0]!;
  if (Array.isArray(uniform)) throw new Error("Expected contiguous std140 data");
  return { groups, block, bytes: uniform.value as Float32Array };
}

function captureLights(lights: readonly (PointLight | SpotLight)[]) {
  const diagnostic = new SpatialLightingCapture(view, undefined, 32, 32, {});
  for (const [entity, light] of lights.entries()) {
    diagnostic.light(light, {
      domain: 0,
      entity,
      priority: 0,
      decision: "admitted",
      kind: light instanceof PointLight ? "point" : "spot",
    });
  }
  return diagnostic;
}

test("the linked fog panorama follows the sky yaw and mip across successive views", () => {
  const { scene, sky, camera, wall } = setup();
  const range = {
    horizonStart: 4,
    horizonEnd: 9,
    shadowFadeStart: 3,
    shadowDistance: 5,
    shadowStrength: 1,
  };
  const bind = (yaw: number, mip: number) => {
    scene.backgroundRotation.y = yaw;
    sky.bind(scene, { ...view, range }, undefined, mip, true);
  };
  bind(0.7, 2.25);
  const shader = { ...ShaderLib.standard, uniforms: { ...ShaderLib.standard.uniforms } };
  type Compile = Parameters<typeof wall.material.onBeforeCompile>;
  wall.material.onBeforeCompile(shader as Compile[0], renderer);
  expect(shader.uniforms.tkSky!.value).toBeNull();
  const check = (mip: number) => {
    const rotation = skyRotation(new Matrix3(), scene.backgroundRotation.y).elements;
    const { bytes } = lightBuffer(scene, camera, wall.material);
    expect(Array.from(bytes.subarray(264, 268))).toEqual([4, 9, 3, 5]);
    expect(Array.from(bytes.subarray(276, 280))).toEqual([
      Math.fround(rotation[0]),
      Math.fround(rotation[2]),
      mip,
      -1,
    ]);
  };
  check(2.25);
  bind(-1.3, 0.5);
  check(0.5);
  const guest = new Scene();
  guest.add(new Mesh(undefined, wall.material));
  const peer = new Atmosphere(new Map());
  peer.bind(
    guest,
    view,
    { mode: "distance", density: 2, start: 0.25, baseY: 0, color: 0x00ff00, falloff: 0 },
    0,
  );
  const shared = lightBuffer(guest, camera, wall.material);
  expect(shared.bytes[0]).toBe(0);
  expect(Array.from(shared.bytes.subarray(260, 264))).toEqual([2, 0.25, 0, 0]);
  expect(Array.from(shared.bytes.subarray(268, 271))).toEqual([0, 1, 0]);
  check(0.5);
  peer.clear(guest);
  expect(Array.from(lightBuffer(guest, camera, wall.material).bytes.subarray(260, 268))).toEqual([
    0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  sky.clear(scene);
});

test("a shared PBR group follows the selected camera and preserves other blocks and native projectors", () => {
  const { scene, camera, point, wall, update } = setup();
  const spot = new SpotLight(0x00ff00, 2, 20);
  spot.position.set(0, 3, 0);
  const projector = new SpotLight();
  projector.map = new Texture();
  const shadow = new PointLight();
  shadow.castShadow = true;
  const tracked = new SpotLight();
  const pivot = new Group();
  pivot.position.set(2, 0, 0);
  pivot.add(tracked.target);
  scene.add(spot, shadow, projector, tracked, pivot);
  update();
  const other = new UniformsGroup().setName("OtherLight");
  const variant = Object.assign(wall.material.clone(), { uniformsGroups: [other] });
  variant.onBeforeRender = wall.material.onBeforeRender;
  const local = Atmosphere.localLights(scene)!;
  local.bind(camera);
  const { block, bytes } = lightBuffer(scene, camera, wall.material);
  expect(bytes.byteLength).toBe(1120);
  expect(Array.from(bytes.subarray(0, 12))).toEqual([1, 1, 0, 0, 1, 2, 3, 10, 3, 0, 0, 2]);
  expect(Array.from(bytes.subarray(244, 255))).toEqual([0, 3, 0, 20, 0, 2, 0, 2, 0, 1, 0]);
  expect(lightBuffer(scene, camera, variant).block).toBe(block);
  expect(variant.uniformsGroups).toEqual([other, block]);
  expect([point, spot, shadow, projector].map((light) => light.layers.mask)).toEqual([0, 0, 1, 1]);
  expect(tracked.layers.test(camera.layers)).toBe(true);
  local.restore();
  expect(point.layers.mask).toBe(1);
  spot.layers.set(2);
  camera.position.set(1, 2, 3);
  local.bind(camera);
  expect(Array.from(bytes.subarray(0, 8))).toEqual([1, 0, 0, 0, 0, 0, 0, 10]);
  local.restore();
  expect(spot.layers.mask).toBe(4);
});

test("shared physical materials read the active scene's table including empty staging and teardown", () => {
  const { scene, camera, sky, wall } = setup();
  const staging = new Scene();
  const reload = new Atmosphere(new Map());
  reload.inheritLightLayout(scene, staging);
  staging.add(new Mesh(undefined, wall.material));
  reload.bind(staging, view, undefined, 0);
  const lit = Atmosphere.localLights(scene)!;
  const cold = Atmosphere.localLights(staging)!;
  lit.bind(camera);
  const display = lightBuffer(scene, camera, wall.material);
  cold.bind(camera);
  const preview = lightBuffer(staging, camera, wall.material);
  expect(display.bytes[0]).toBe(1);
  expect(preview.bytes[0]).toBe(0);
  expect(preview.block).not.toBe(display.block);
  cold.restore();
  let released = 0;
  preview.block.addEventListener("dispose", () => released++);
  reload.clear(staging);
  expect(released).toBe(1);
  expect(lightBuffer(scene, camera, wall.material).block).toBe(display.block);
  lit.restore();
  sky.clear(scene);
});

test("staging a wider layout releases both buffers and restores the displayed program's blocks", () => {
  const { sky, scene, camera, wall, update } = setup();
  const ledger = new PhysicalResourceLedger();
  LocalLightBuffers.for(renderer).backfill(ledger);
  const displayed = Atmosphere.localLights(scene)!;
  displayed.bind(camera);
  const original = lightBuffer(scene, camera, wall.material).block;
  displayed.restore();

  const reload = new Atmosphere(new Map());
  const staging = new Scene();
  staging.add(new Mesh(undefined, wall.material));
  reload.inheritLightLayout(scene, staging);
  setLightingView(staging, {
    mode: "direct",
    quality: "high",
    camera,
    probes: new LightProbeView3D(),
  });
  reload.bind(staging, view, undefined, 0);
  const prepared = Atmosphere.prepare(staging)!;
  prepared.bind(camera);
  const preview = lightBuffer(staging, camera, wall.material);
  expect(preview.groups).toHaveLength(2);
  expect(preview.bytes[0]).toBe(0);
  expect(ledger.snapshot().buffers.live).toBe(3);
  prepared.restore();
  reload.clear(staging);
  expect(ledger.snapshot().buffers.live).toBe(1);

  update();
  displayed.bind(camera);
  const restored = lightBuffer(scene, camera, wall.material);
  expect(restored.groups).toEqual([original]);
  expect(restored.bytes[0]).toBe(1);
  displayed.restore();
  sky.clear(scene);
  expect(ledger.snapshot().buffers.live).toBe(0);
});

test("a receiver shared with an idle fog scene still binds its prepared light layout", () => {
  const { sky, scene, camera, wall, update } = setup();
  const idle = new Scene();
  const atmosphere = new Atmosphere(new Map());
  atmosphere.bind(
    idle,
    view,
    {
      mode: "distance",
      density: 0.1,
      start: 0,
      color: 0,
      baseY: 0,
      falloff: 0,
    },
    0,
  );
  setLightingView(scene, {
    mode: "clustered",
    quality: "high",
    camera,
    probes: new LightProbeView3D(),
  });
  update();
  const local = Atmosphere.localLights(scene)!;
  local.bind(camera);
  const lit = lightBuffer(scene, camera, wall.material);
  expect(lit.groups).toHaveLength(2);
  local.restore();
  idle.add(new Mesh(undefined, wall.material));
  atmosphere.bind(idle, view, undefined, 0);
  const dark = lightBuffer(idle, camera, wall.material);
  expect(dark.groups).toHaveLength(2);
  expect(dark.bytes[0]).toBe(0);
  expect(dark.block).not.toBe(lit.block);
  const key = wall.material.customProgramCacheKey();
  Atmosphere.prepare(idle);
  expect(wall.material.customProgramCacheKey()).toBe(key);
  expect(lightBuffer(idle, camera, wall.material).block).toBe(dark.block);
  atmosphere.clear(idle);
  sky.clear(scene);
});

test("native light consumers preserve Three's roster without double shading PBR meshes", () => {
  const { scene, point, wall, camera, update } = setup();
  const local = Atmosphere.localLights(scene)!;
  const submit = (helpers = false) => {
    Atmosphere.localLights(scene, helpers)!.bind(camera);
    const result = [point.layers.mask, lightBuffer(scene, camera, wall.material).bytes[0]];
    local.restore();
    return result;
  };
  expect(submit()).toEqual([0, 1]);
  for (const material of [
    new MeshLambertMaterial(),
    new MeshPhongMaterial(),
    new MeshToonMaterial(),
  ]) {
    const extra = new Mesh(undefined, material);
    scene.add(extra);
    expect(submit(true)).toEqual([0, 1]);
    expect(lightBuffer(scene, camera, material).block).toBe(
      lightBuffer(scene, camera, wall.material).block,
    );
    scene.remove(extra);
  }
  const custom = new MeshPhongMaterial();
  custom.onBeforeCompile = (shader) => {
    shader.fragmentShader += "\n";
  };
  for (const material of [custom, new ShadowMaterial(), new ShaderMaterial({ lights: true })]) {
    const extra =
      material instanceof ShaderMaterial
        ? new Line(undefined, material)
        : new Mesh(undefined, [wall.material, material]);
    scene.add(extra);
    update();
    expect(submit()).toEqual([1, 0]);
    extra.visible = false;
    update();
    expect(submit()).toEqual([0, 1]);
    scene.remove(extra);
  }
  scene.overrideMaterial = new MeshPhysicalMaterial();
  expect(submit()).toEqual([0, 1]);
  expect(lightBuffer(scene, camera, scene.overrideMaterial).bytes[0]).toBe(1);
  scene.overrideMaterial = new MeshLambertMaterial();
  expect(submit()).toEqual([0, 1]);
  const preview = new MeshPhysicalMaterial();
  preview.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace("#include <lights_fragment_begin>", "");
  };
  scene.overrideMaterial = null;
  const managed = createSurfaceGL({
    name: "grain",
    sourceFile: "grain.shader.wgsl",
    sourceHash: "grain",
    lighting: "pbr",
    reads: [],
    uniforms: {},
    spatial: { stage: "opaque", map: false, normal: false, color: false, depth: false, uv: true },
    fragment: "precision highp float; varying vec4 tkTint; vec4 tkSurface() { return vec4(1.0); }",
  });
  const surface = new Mesh(undefined, managed.material);
  scene.add(surface);
  update();
  expect(submit()).toEqual([0, 1]);
  expect(lightBuffer(scene, camera, managed.material).bytes[0]).toBe(1);
  scene.remove(surface);
  managed.material.dispose();
  const scripted = new Mesh(undefined, preview);
  scene.add(scripted);
  update();
  expect(submit()).toEqual([1, 0]);
  scene.remove(scripted);
  update();
  scene.overrideMaterial = preview;
  expect(submit()).toEqual([1, 0]);
  scene.overrideMaterial = custom;
  expect(submit()).toEqual([1, 0]);
  wall.material.allowOverride = false;
  expect(submit()).toEqual([0, 1]);
  wall.material.allowOverride = true;
  scene.overrideMaterial = null;
  // Inspectors can attach additional consumers after view selection.
  const helper = new Mesh(undefined, new MeshPhysicalMaterial());
  scene.add(helper);
  expect(submit(true)).toEqual([0, 1]);
  expect(lightBuffer(scene, camera, helper.material).bytes[0]).toBe(1);
  const inspector = new Mesh(undefined, custom);
  scene.add(inspector);
  expect(submit(true)).toEqual([1, 0]);
  inspector.layers.set(1);
  expect(submit(true)).toEqual([0, 1]);
});

test("only admitted rows enter the table and excess lights retain their native layers", () => {
  const { scene, camera, wall, point, update } = setup();
  const spots = Array.from({ length: 17 }, () => new SpotLight());
  scene.add(...spots);
  update();
  const lights = Atmosphere.localLights(scene)!;
  lights.bind(camera);
  const { bytes } = lightBuffer(scene, camera, wall.material);
  expect(Array.from(bytes.subarray(0, 2))).toEqual([1, 15]);
  expect(Array.from(bytes.subarray(4, 7))).toEqual([1, 2, 3]);
  expect(spots.filter((spot) => spot.layers.test(camera.layers))).toEqual(spots.slice(15));
  lights.restore();
  expect([point, ...spots].every((light) => light.layers.test(camera.layers))).toBe(true);
});

test("full-scene preparation gives hidden receivers the display layout without admitting hidden lights", () => {
  const { scene, camera, wall, update } = setup();
  const root = new Group();
  const receiver = new MeshPhysicalMaterial();
  const hidden = new PointLight();
  root.add(new Mesh(undefined, [receiver, wall.material]));
  root.visible = hidden.visible = false;
  scene.add(root, hidden);
  update();
  Atmosphere.prepare(scene);
  const key = receiver.customProgramCacheKey();
  const version = receiver.version;
  const shader = { ...ShaderLib.physical, uniforms: { ...ShaderLib.physical.uniforms } };
  type Compile = Parameters<typeof receiver.onBeforeCompile>;
  receiver.onBeforeCompile(shader as Compile[0], {} as Compile[1]);
  expect(shader.fragmentShader).toContain("layout(std140) uniform TkLocalLights");
  const lights = Atmosphere.localLights(scene)!;
  lights.bind(camera);
  expect(hidden.layers.mask).toBe(1);
  expect(lightBuffer(scene, camera, receiver).bytes[0]).toBe(1);
  lights.restore();
  root.visible = hidden.visible = true;
  update();
  expect(receiver.customProgramCacheKey()).toBe(key);
  expect(receiver.version).toBe(version);
  lights.bind(camera);
  expect(lightBuffer(scene, camera, receiver).bytes[0]).toBe(2);
  lights.restore();
});

test("unlit geometry passes skip the table and diagnostic windows account for each live block once", () => {
  const { scene, camera, sky, wall } = setup();
  const buffers = LocalLightBuffers.for(renderer);
  const ledger = new PhysicalResourceLedger();
  ledger.tracking = false;
  buffers.backfill(ledger);
  const local = Atmosphere.localLights(scene)!;
  local.bind(camera);
  const prepass = surfaceGL(renderer).material(wall.material, true);
  prepass.onBeforeRender(renderer, scene, camera, wall.geometry, wall, new Group());
  ledger.tracking = true;
  buffers.backfill(ledger);
  expect(ledger.snapshot().buffers.live).toBe(0);
  ledger.tracking = false;
  const { block } = lightBuffer(scene, camera, wall.material);
  const warmup = lightBuffer(new Scene(), camera, wall.material);
  expect(warmup.bytes[0]).toBe(0);
  expect(lightBuffer(scene, camera, wall.material).block).toBe(block);
  local.restore();
  ledger.tracking = true;
  buffers.backfill(ledger);
  buffers.backfill(ledger);
  expect(ledger.snapshot().buffers).toMatchObject({ live: 2, created: 2, estimatedBytes: 2240 });
  ledger.tracking = false;
  sky.clear(scene);
  expect(ledger.snapshot().buffers.live).toBe(1);
  buffers.dispose();
  expect(ledger.snapshot().buffers).toMatchObject({ live: 0, released: 2, estimatedBytes: 0 });
});

test("an auto camera warms its exclusive material for the frame's later expanded camera", () => {
  const sky = new Atmosphere(new Map());
  const scene = new Scene();
  const first = new OrthographicCamera();
  const second = new OrthographicCamera();
  const panel = new Mesh(undefined, new MeshPhysicalMaterial());
  const shared = { expanded: true, quality: "high", probes: new LightProbeView3D() } as const;
  scene.add(panel);
  const select = (camera: OrthographicCamera, mode: "auto" | "clustered") => {
    setLightingView(scene, { ...shared, mode, camera });
    sky.bind(scene, view, undefined, 0);
  };

  setLightingView(scene, { ...shared, expanded: false, mode: "auto", camera: first });
  sky.bind(scene, view, undefined, 0);
  expect(Atmosphere.prepare(scene)).toBeUndefined();
  select(first, "auto");
  expect(Atmosphere.prepare(scene)).toBeDefined();
  const key = panel.material.customProgramCacheKey();
  const version = panel.material.version;
  panel.visible = false;
  select(second, "clustered");
  Atmosphere.prepare(scene);
  panel.visible = true;
  select(first, "auto");
  expect(panel.material.customProgramCacheKey()).toBe(key);
  expect(panel.material.version).toBe(version);
  expect(lightBuffer(scene, first, panel.material).groups).toHaveLength(2);
  sky.clear(scene);
});

test("an empty prepared view admits 256 ordinary lights without new material layouts", () => {
  const sky = new Atmosphere(new Map());
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  const probes = new LightProbeView3D();
  const wall = new Mesh(undefined, new MeshStandardMaterial());
  scene.add(wall);
  setLightingView(scene, { mode: "clustered", quality: "high", camera, probes });
  sky.bind(scene, view, undefined, 0);
  const prepared = Atmosphere.prepare(scene);
  expect(prepared).toBeDefined();
  const key = wall.material.customProgramCacheKey();
  const version = wall.material.version;
  const lights = Array.from({ length: 256 }, (_, i) => {
    const light = i % 2 ? new SpotLight() : new PointLight();
    light.position.set(-0.94, 0.9, -0.3);
    light.distance = 0.08;
    if (light instanceof SpotLight) light.target.position.set(-0.94, 0.9, -0.4);
    return light;
  });
  const shadow = new SpotLight();
  shadow.castShadow = true;
  const projector = new SpotLight();
  projector.map = new Texture();
  scene.add(...lights, shadow, projector);
  const ledger = new PhysicalResourceLedger();
  LocalLightBuffers.for(renderer).backfill(ledger);
  const render = (mode: "clustered" | "direct") => {
    const diagnostic = captureLights(lights);
    setLightingView(scene, { mode, quality: "high", camera, probes, diagnostic });
    sky.bind(scene, view, undefined, 0, true);
    const local = Atmosphere.localLights(scene)!;
    local.bind(camera);
    try {
      expect(wall.material.customProgramCacheKey()).toBe(key);
      expect(wall.material.version).toBe(version);
      expect(lights.every((light) => !light.layers.test(camera.layers))).toBe(true);
      expect([shadow.layers.mask, projector.layers.mask]).toEqual([1, 1]);
      expect(diagnostic.report.directReason).toBeUndefined();
      renderer.info.render.frame++;
      const { groups } = lightBuffer(scene, camera, wall.material);
      for (const group of groups) {
        let bytes = 0;
        for (const uniform of group.uniforms.flat()) bytes += uniform.value.byteLength;
        expect(bytes).toBeLessThanOrEqual(MAX_GLOBAL_SHADER_PARAMS_BYTES);
      }
      return diagnostic.report;
    } finally {
      local.restore();
    }
  };
  const clustered = render("clustered");
  expect(clustered.clusters?.words).toBe(8);
  expect(lightingCandidates(clustered, 0, 0, 0).sort((a, b) => a - b)).toEqual(
    Array.from({ length: 256 }, (_, i) => i),
  );
  expect(lightingCandidates(clustered, 8, 4)).toEqual([]);
  expect(lights.every((light) => light.layers.test(camera.layers))).toBe(true);
  expect(render("direct").clusters).toBeUndefined();
  camera.rotation.z = Math.PI;
  const rotated = render("clustered");
  expect(lightingCandidates(rotated, 0, 0, 0)).toEqual([]);
  expect(lightingCandidates(rotated, 15, 8, 0)).toHaveLength(256);
  camera.setViewOffset(64, 32, 56, 0, 8, 32);
  const cropped = render("clustered");
  expect(lightingCandidates(cropped, 12, 8, 0)).toHaveLength(256);
  expect(lightingCandidates(clustered, 0, 0, 0)).toHaveLength(256);
  for (const light of lights) light.distance = 0;
  const dense = render("clustered");
  expect(dense.directReason).toBe("dense");
  expect(dense.clusters).toBeUndefined();
  expect(lightingCandidates(dense, 8, 4)).toHaveLength(256);
  scene.remove(...lights.splice(16));
  const few = render("clustered");
  expect(few.directReason).toBe("few");
  expect(few.clusters).toBeUndefined();
  expect(lightingCandidates(few, 8, 4)).toHaveLength(16);
  expect(clustered.cost.tableBytes).toBe(ledger.snapshot().buffers.estimatedBytes);
  sky.clear(scene);
  expect(ledger.snapshot().buffers.live).toBe(0);
});

test("an external native inspector keeps a bounded roster while physical receivers keep every light", () => {
  const { sky, scene, point, camera, wall, update } = setup();
  point.distance = 0;
  const shadow = new SpotLight();
  shadow.castShadow = true;
  const projector = new SpotLight();
  projector.map = new Texture();
  const inspector = new Mesh(undefined, new ShaderMaterial({ lights: true }));
  const ordinary = Array.from({ length: 61 }, () => {
    const light = new PointLight(0xffffff, 1, 0.1);
    light.position.z = -2;
    return light;
  });
  const lamps = [point, ...ordinary, shadow, projector];
  scene.add(...lamps.slice(1), inspector);
  // Reattaching a lamp changes traversal order but not the view's admission order.
  scene.remove(point);
  scene.add(point);
  const diagnostic = captureLights(lamps);
  setLightingView(scene, {
    mode: "clustered",
    quality: "medium",
    camera,
    admitted: lamps,
    probes: new LightProbeView3D(),
    diagnostic,
  });
  update();
  const local = Atmosphere.localLights(scene, true)!;
  local.bind(camera);
  try {
    expect(lamps.filter((lamp) => lamp.layers.test(camera.layers))).toHaveLength(16);
    expect(point.layers.test(camera.layers)).toBe(true);
    expect(ordinary[13]!.layers.test(camera.layers)).toBe(false);
    expect([shadow.layers.mask, projector.layers.mask]).toEqual([1, 1]);
    expect(diagnostic.report.nativeMaterialLightLimit).toBe(16);
    expect(diagnostic.report.clusters).toBeUndefined();
    lightBuffer(scene, camera, wall.material);
    expect(diagnostic.report.clusters?.slots).toHaveLength(48);
    expect(lightingCandidates(diagnostic.report, 8, 4)).toHaveLength(64);
    expect(lightingCandidates(diagnostic.report, 0, 0)).toHaveLength(16);
    expect(diagnostic.cost.uploadBytes).toBe(5568);
  } finally {
    local.restore();
  }
  expect(lamps.every((lamp) => lamp.layers.test(camera.layers))).toBe(true);
  sky.clear(scene);
});

test("a retired view drops the light roster and capture but keeps its prepared blocks", () => {
  const { sky, scene, point, camera, wall, update } = setup();
  const lighting = {
    mode: "clustered",
    quality: "high",
    camera,
    probes: new LightProbeView3D(),
  } as const;
  const diagnostic = captureLights([point]);
  setLightingView(scene, { ...lighting, diagnostic });
  update();
  const table = Atmosphere.localLights(scene)!;
  table.bind(camera);
  const { block, bytes } = lightBuffer(scene, camera, wall.material);
  const key = wall.material.customProgramCacheKey();
  expect(bytes[0]).toBe(1);
  table.restore();
  scene.remove(point);
  setLightingView(scene, undefined);
  Atmosphere.retire(scene);
  expect(table.entries).toHaveLength(0);
  expect(table.view).toBeUndefined();
  expect(bytes[0]).toBe(0);
  scene.add(new SpotLight());
  setLightingView(scene, lighting);
  update();
  const next = Atmosphere.localLights(scene)!;
  next.bind(camera);
  expect(lightBuffer(scene, camera, wall.material).block).toBe(block);
  expect(wall.material.customProgramCacheKey()).toBe(key);
  expect(Array.from(bytes.subarray(0, 2))).toEqual([0, 1]);
  next.restore();
  sky.clear(scene);
});

test("physical receivers preserve native spot angles in shadow and projector order", () => {
  const { sky, scene, camera, wall, update } = setup();
  const narrow = new SpotLight(0xffffff, 1, 4, 1e-9, 0.5);
  const projector = new SpotLight(0xffffff, 1, 4, 0.35);
  projector.map = new Texture();
  const shadow = new SpotLight(0xffffff, 1, 4, 0.0001);
  shadow.castShadow = true;
  const inspector = new Mesh(undefined, new ShaderMaterial({ lights: true }));
  scene.add(narrow, projector, shadow, inspector);
  update();
  const table = Atmosphere.localLights(scene)!;
  const shader = { ...ShaderLib.standard, uniforms: { ...ShaderLib.standard.uniforms } };
  type Compile = Parameters<typeof wall.material.onBeforeCompile>;
  wall.material.onBeforeCompile(shader as Compile[0], renderer);
  table.bind(camera);
  const { bytes } = lightBuffer(scene, camera, wall.material);
  const limits = shader.uniforms.tkSpotLimits!.value;
  expect(bytes[1]).toBe(0);
  expect(limits[0].x).toBe(Math.fround(1e-8));
  expect(limits[1].x).toBe(Math.fround(2 * (1 - Math.cos(projector.angle))));
  expect(limits[2].x).toBe(Math.fround(1e-18));
  expect(limits[2].y).toBe(Math.fround(2.5e-19));
  table.restore();
  inspector.visible = false;
  shadow.layers.set(1);
  update();
  table.bind(camera);
  expect(bytes[1]).toBe(1);
  expect(bytes[255]).toBe(Math.fround(1e-18));
  expect(bytes[256]).toBe(Math.fround(2.5e-19));
  expect(limits[0].x).toBe(Math.fround(2 * (1 - Math.cos(projector.angle))));
  table.restore();
  Atmosphere.retire(scene);
  expect(table.spots).toHaveLength(0);
  sky.clear(scene);
});
