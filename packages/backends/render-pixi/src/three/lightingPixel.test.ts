import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { LightProbeView3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { SpatialLightingCapture, view3D, settleSpatialLighting, emptyStats } from "@takten/render";
import {
  DirectionalLight,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  SpotLight,
} from "three";
import { MeshBasicNodeMaterial, MeshStandardNodeMaterial } from "three/webgpu";
import { vec3 } from "three/tsl";

import { receiverReference, inspectLightingPixel } from "./lightingPixel";
import { setLightingView } from "./lightingView";
import { shadowSample } from "./shadowAtlas";
import { ShadowDepth } from "./shadowDepth";

test("lighting controls exclude overlays and shadow maps belonging to other views", async () => {
  const { world } = buildTestApp(createApp({ maxEntities: 2 }));
  const view = view3D({
    pose: affine3D.identity(),
    viewport: { x: 0, y: 0, width: 1, height: 1 },
    projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
    clearColor: 0,
  });
  const scene = new Scene();
  const camera = new OrthographicCamera();
  const lamp = new SpotLight();
  lamp.castShadow = true;
  // A shared lamp can retain the map from the previous camera, even on a frame with no receiver.
  const atlas = new ShadowDepth(16, true, false, "spatial.shadow.atlas");
  shadowSample(lamp).atlas = atlas;
  scene.add(lamp);
  setLightingView(scene, { camera, mode: "auto", quality: "high", probes: new LightProbeView3D() });
  for (const [helpers, domain] of [
    [true, 1],
    [false, undefined],
    [false, 0],
  ] as const) {
    const capture = new SpatialLightingCapture(view, undefined, 1, 1, {
      pixel: { world: "game", camera: view.camera, x: 0, y: 0, shadowMap: true },
    });
    capture.light(lamp, {
      domain: 0,
      entity: 3,
      decision: "admitted",
      kind: "spot",
      priority: 0,
      shadow: "mapped",
    });
    if (domain !== undefined)
      capture.shadow({
        domain,
        entity: 3,
        size: 16,
        faces: 1,
        static: "reused",
        dynamic: "empty",
        draws: 0,
      });
    const source = {};
    const prepared = { scene, camera };
    const spatial = {
      complete: true,
      pendingView: () => false,
      prepareView: () => prepared,
      useVisibleRoots() {},
      restoreRoots() {},
    };
    let draws = 0;
    let channel = 0;
    const device = {
      available: true,
      renderer: {
        updateFrame() {},
        copyTextureToTexture() {},
        setRenderTarget() {},
        render() {},
        readRenderTargetPixelsAsync() {
          return Promise.resolve(new Uint8Array(64 * 64 * 4).fill(201));
        },
      },
      enter() {},
      leave() {},
      draw() {
        draws++;
        channel = lamp.intensity * (1 - lamp.shadow.intensity);
      },
      readLinearPixel(key: object) {
        return Promise.resolve([key === source && helpers ? 1 : channel, 0, 0]);
      },
      release() {},
    };
    if (helpers) capture.report.overlay = true;
    inspectLightingPixel(
      capture,
      spatial as never,
      device as never,
      view,
      undefined,
      source,
      () => true,
      world,
    );
    await settleSpatialLighting({
      backend: "webgpu",
      tier: "high",
      stats: emptyStats(),
      passes: [],
      batchBreaks: [],
      spatial: {
        instances: 0,
        geometryBytes: 0,
        textureBytes: 0,
        targetBytes: 0,
        views: [
          {
            world: "game",
            camera: view.camera,
            refreshed: true,
            instances: 0,
            draws: 1,
            lighting: capture.report,
          },
        ],
      },
    });
    expect(capture.report.pixel).toMatchObject({
      status: "measured",
      color: [0, 0, 0],
      visibleFraction: 0,
      withoutShadow: [1, 0, 0],
    });
    expect(draws).toBe(helpers ? 3 : 2);
    const pixel = capture.report.pixel!;
    if (pixel.status !== "measured") throw new Error(pixel.status);
    expect(pixel.shadowMap?.faces[0]?.[0]).toBe(domain === 0 ? 201 : undefined);
    expect(lamp.intensity).toBe(1);
    expect(lamp.shadow.intensity).toBe(1);
  }
  atlas.dispose();
  lamp.dispose();
});

test("geometry reference uses displayed instances and layers without declaring pixel visibility", () => {
  const { world, presentation } = buildTestApp(
    createApp({ maxEntities: 4, presentationEntities: 4 }),
  );
  const owner = presentation.spawn();
  const view = view3D({
    pose: { ...affine3D.identity(), m23: 5 },
    viewport: { x: 4, y: 8, width: 5, height: 5 },
    projection: { kind: "orthographic", height: 5, near: 0.1, far: 10 },
    clearColor: 0,
  });
  const capture = new SpatialLightingCapture(view, undefined, 5, 5, {
    pixel: { camera: view.camera, world: "game", x: 3, y: 1 },
  });
  const scene = new Scene();
  const camera = new OrthographicCamera(-2.5, 2.5, 2.5, -2.5, 0.1, 10);
  camera.position.z = 5;
  camera.updateMatrixWorld();
  setLightingView(scene, { camera, mode: "auto", quality: "high", probes: new LightProbeView3D() });
  const lamp = new SpotLight();
  lamp.position.set(1, 1, -2);
  lamp.target.position.set(6, 1, -2);
  lamp.distance = 1;
  const geometry = new PlaneGeometry();
  const mesh = new InstancedMesh<PlaneGeometry, MeshStandardMaterial | MeshStandardNodeMaterial>(
    geometry,
    new MeshStandardMaterial(),
    1,
  );
  mesh.userData = { world: presentation, entities: [owner] };
  mesh.setMatrixAt(0, new Matrix4().makeTranslation(1, 1, 0));
  mesh.receiveShadow = true;
  const front = new Mesh<PlaneGeometry, MeshBasicMaterial | MeshBasicNodeMaterial>(
    geometry,
    new MeshBasicMaterial(),
  );
  front.position.set(1, 1, 2);
  front.layers.set(1);
  scene.add(mesh, front);
  scene.updateMatrixWorld();
  const reference = receiverReference(scene, capture, lamp, world);
  expect(reference?.position[0]).toBeCloseTo(1, 10);
  expect(reference?.position[1]).toBeCloseTo(1, 10);
  expect(reference).toMatchObject({
    owner: { world: "presentation", entity: owner },
    depth: 5,
    material: "lit",
    receiveShadow: true,
    range: "outside",
    cone: "outside",
    facing: -1,
  });
  const sun = new DirectionalLight();
  sun.position.set(0, 0, 10);
  expect(receiverReference(scene, capture, sun, world)?.facing).toBe(1);
  sun.target.position.set(0, 0, 12);
  expect(receiverReference(scene, capture, sun, world)?.facing).toBe(-1);
  const mapped = new MeshStandardNodeMaterial();
  mapped.lightMapNode = vec3(0, 0.7, 0);
  mesh.material = mapped;
  expect(receiverReference(scene, capture, lamp, world)?.material).toBe("lightmap");
  camera.layers.enable(1);
  expect(receiverReference(scene, capture, lamp, world)).toMatchObject({
    material: "unlit",
    depth: 3,
  });
  front.material = new MeshBasicNodeMaterial();
  expect(receiverReference(scene, capture, lamp, world)?.material).toBe("unlit");
  expect(capture.report.pixel?.status).toBe("unavailable");
});

test("the receiver reference distinguishes a narrow spot axis from the exterior", () => {
  const { world } = buildTestApp(createApp({ maxEntities: 2 }));
  const view = view3D({
    pose: { ...affine3D.identity(), m23: 5 },
    viewport: { x: 0, y: 0, width: 129, height: 65 },
    projection: { kind: "orthographic", height: 0.02, near: 0.1, far: 10 },
    clearColor: 0,
  });
  const capture = new SpatialLightingCapture(view, undefined, 129, 65, {
    pixel: { camera: view.camera, world: "game", x: 64, y: 32 },
  });
  const scene = new Scene();
  scene.add(new Mesh(new PlaneGeometry(), new MeshStandardMaterial()));
  const camera = new OrthographicCamera(-0.02, 0.02, 0.01, -0.01, 0.1, 10);
  camera.position.z = 5;
  camera.updateMatrixWorld();
  setLightingView(scene, {
    camera,
    mode: "clustered",
    quality: "high",
    probes: new LightProbeView3D(),
  });
  const lamp = new SpotLight();
  lamp.position.set(0, 0, 3);
  const at = (angle: number) => {
    lamp.target.position.x = 3 * Math.tan(angle);
    return receiverReference(scene, capture, lamp, world)?.cone;
  };
  for (const angle of [1e-9, 0.0001, 0.35, 0.55].map(Math.fround)) {
    lamp.angle = angle;
    expect(at(0)).toBe("inside");
    expect(at(angle * 0.99)).toBe("inside");
    expect(at(angle)).toBe("outside");
    expect(at(angle * 1.01)).toBe("outside");
  }
  lamp.angle = 1e-25;
  expect(at(0)).toBe("inside");
  expect(at(1e-8)).toBe("outside");
});
