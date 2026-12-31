import type { World } from "@takten/ecs";
import { IndoorSky3D, probeReference } from "@takten/graphics3d";
import {
  sameSpatialLight,
  spotConeLimit,
  spatialLightId,
  type SpatialLightingCapture,
  type SpatialLightingSample,
  type SpatialReceiverReference,
  type View3D,
} from "@takten/render";
import {
  DataUtils,
  DirectionalLight,
  HalfFloatType,
  InstancedMesh,
  Light,
  Matrix3,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PointLight,
  Raycaster,
  SpotLight,
  Vector2,
  WebGLRenderer,
  type Object3D,
  type WebGLRenderTarget,
  type Scene,
  type RenderTarget,
} from "three";
import type { SpatialDevice } from "./device";
import { lightingView } from "./lightingView";
import { geometryBatches } from "./geometryBatch";
import { crowds } from "./crowd";
import { probeNodes } from "./probes";
import type { SpatialScene } from "./scene";
import { readShadowPreview } from "./shadowPreview";

/** CPU reference only. Fragment coverage, custom displacement and mapped normals can differ. */
export function receiverReference(
  scene: Scene,
  capture: SpatialLightingCapture,
  light: object | undefined,
  game: World,
): SpatialReceiverReference | undefined {
  const view = lightingView(scene);
  if (!view || !capture.pixel) return;
  const { camera } = view;
  const { width, height } = capture.report;
  const { x, y } = capture.pixel;
  const ray = new Raycaster();
  ray.layers.mask = camera.layers.mask;
  ray.setFromCamera(new Vector2((2 * x + 1) / width - 1, 1 - (2 * y + 1) / height), camera);
  const meshes: Mesh[] = [];
  const variants = new Map<Mesh, Mesh>();
  for (const root of scene.children) {
    if (!root.visible) continue;
    root.updateMatrixWorld(true);
    root.traverseVisible((object) => {
      if (
        !(object instanceof Mesh) ||
        !object.geometry.hasAttribute("position") ||
        !object.layers.test(camera.layers)
      )
        return;
      const group = geometryBatches.get(object);
      const crowd = crowds.get(object);
      if (group) {
        // The compact index may still describe the previous camera. Raycast the
        // original triangles with the same captured world matrices as selection.
        for (const member of group.members) {
          const proxy = new Mesh(member.mesh.geometry, object.material);
          proxy.userData = { world: member.world, entity: member.entity };
          proxy.layers.mask = object.layers.mask;
          proxy.receiveShadow = object.receiveShadow;
          proxy.matrixWorld.copy(group.slots.get(member.mesh.geometry)!.matrix);
          meshes.push(proxy);
        }
      } else if (crowd && !crowd.vertex) {
        for (const member of crowd.selected) {
          meshes.push(member.mesh);
          variants.set(member.mesh, object);
        }
      } else meshes.push(object);
    });
  }
  // The batch owns the camera layer. Its original meshes have their layers
  // disabled to keep Three from drawing them a second time.
  const hits: import("three").Intersection<Mesh>[] = [];
  for (const mesh of meshes) mesh.raycast(ray, hits);
  hits.sort((a, b) => a.distance - b.distance);
  for (const hit of hits) {
    const { object, point, face, instanceId } = hit;
    if (!face) continue;
    const surface = variants.get(object) ?? object;
    const material = Array.isArray(surface.material)
      ? surface.material[face.materialIndex]
      : surface.material;
    if (!material?.visible || !material.colorWrite) continue;
    const depth = -point.clone().applyMatrix4(camera.matrixWorldInverse).z;
    if (depth < camera.near || depth > camera.far) continue;
    const transform = object.matrixWorld.clone();
    if (object instanceof InstancedMesh && instanceId !== undefined) {
      const local = new Matrix4();
      object.getMatrixAt(instanceId, local);
      transform.multiply(local);
    }
    const normalMatrix = new Matrix3().getNormalMatrix(transform);
    const geometric = face.normal.clone().applyNormalMatrix(normalMatrix);
    if (geometric.dot(ray.ray.direction) > 0) geometric.negate();
    const normal = hit.normal ? hit.normal.clone().applyNormalMatrix(normalMatrix) : geometric;
    if (normal.lengthSq() === 0) continue;
    const lit =
      material instanceof MeshStandardMaterial || "isMeshStandardNodeMaterial" in material;
    const mapped =
      ("lightMap" in material && material.lightMap) ||
      ("lightMapNode" in material &&
        material.lightMapNode &&
        material.lightMapNode !== probeNodes.get(view.probes));
    const kind = lit
      ? mapped
        ? "lightmap"
        : "lit"
      : material instanceof MeshBasicMaterial || "isMeshBasicNodeMaterial" in material
        ? "unlit"
        : "custom";
    const skipped = capture.probeSkipped(material)
      ? "limit"
      : kind !== "lit"
        ? "material"
        : undefined;
    const local = light instanceof PointLight || light instanceof SpotLight ? light : undefined;
    const offset = local?.position.clone().sub(point);
    const range =
      local && offset
        ? local.distance > 0 && offset.lengthSq() >= local.distance * local.distance
          ? "outside"
          : "inside"
        : undefined;
    const axis =
      light instanceof SpotLight || light instanceof DirectionalLight
        ? light.position.clone().sub(light.target.position).normalize()
        : undefined;
    const toLamp = offset?.normalize() ?? axis;
    let cone: SpatialReceiverReference["cone"];
    if (axis && toLamp && light instanceof SpotLight) {
      const separation = axis.distanceToSquared(toLamp);
      // Round both sides to f32 so equality at the authored edge stays outside.
      cone =
        separation === 0 || Math.fround(separation) < spotConeLimit(light.angle)
          ? "inside"
          : "outside";
    }
    // Only the scene's own roots carry engine identities. Model descendants can contain arbitrary extras.
    let root: Object3D = object;
    while (root.parent && root.parent !== scene) root = root.parent;
    const { world, entities, entity } = root.userData;
    const owner = instanceId !== undefined && entities ? entities[instanceId] : entity;
    return {
      owner:
        world && owner !== undefined
          ? { world: world === game ? "game" : "presentation", entity: owner }
          : undefined,
      position: point.toArray(),
      normal: normal.toArray(),
      depth,
      material: kind,
      receiveShadow: object.receiveShadow,
      skyVisibility:
        lit && view.indoor
          ? IndoorSky3D.visibility(
              view.indoor,
              point
                .clone()
                .addScaledVector(normal, IndoorSky3D.surfaceOffset)
                .applyMatrix4(camera.matrixWorldInverse),
            )
          : undefined,
      range,
      facing: toLamp?.dot(normal),
      cone,
      probe: probeReference(view.probes.volumes, point, normal, skipped, geometric),
    };
  }
  return undefined;
}

/** Three uses top-down row indices on WebGPU and bottom-up on WebGL. */
export async function readLinearPixel(
  renderer: SpatialDevice["renderer"],
  target: RenderTarget,
  x: number,
  y: number,
): Promise<SpatialLightingSample["color"]> {
  const hdr = target.texture.type === HalfFloatType;
  const values =
    renderer instanceof WebGLRenderer
      ? await renderer.readRenderTargetPixelsAsync(
          target as WebGLRenderTarget,
          x,
          target.height - y - 1,
          1,
          1,
          hdr ? new Uint16Array(4) : new Uint8Array(4),
        )
      : await renderer.readRenderTargetPixelsAsync(target, x, y, 1, 1);
  const channel = (n: number) => (hdr ? DataUtils.fromHalfFloat(n) : n / 255);
  return [channel(values[0]!), channel(values[1]!), channel(values[2]!)];
}

/** Replay accepted lights after publication so controls do not change the picture or frame costs. */
export function inspectLightingPixel(
  capture: SpatialLightingCapture,
  scene: SpatialScene,
  device: SpatialDevice,
  view: View3D,
  target: number | undefined,
  key: object,
  current: () => boolean,
  game: World,
) {
  const pixel = capture.pixel;
  if (!pixel) return;
  if (!scene.complete || scene.pendingView(view)) {
    capture.unavailable("Waiting for scene geometry");
    return;
  }
  const row = capture.selectedLight();
  if (pixel.light && !row) return;
  const light = row && capture.source(row);
  const { width, height } = capture.report;
  const renderer = device.renderer;
  const controls = {};
  async function sample(): Promise<SpatialLightingSample> {
    const { x, y } = pixel!;
    const prepared = scene.prepareView(view, target, width, height, key, true);
    if (row && (!(light instanceof Light) || !light.visible))
      throw new Error("Selected light left the view before inspection");
    const reference = receiverReference(prepared.scene, capture, light, game);
    function replay() {
      if (!(renderer instanceof WebGLRenderer)) renderer.updateFrame(0);
      device.draw(prepared.scene, prepared.camera, controls, width, height, {
        ...prepared,
        pass: "screenshot",
        inspectionOf: key,
        view,
        clearColor: view.clearColor,
        clearAlpha: capture.report.clearAlpha ?? 1,
      });
      return device.readLinearPixel(controls, x, y);
    }
    const reads: ReturnType<typeof replay>[] = [];
    try {
      scene.useVisibleRoots();
      try {
        reads.push(capture.report.overlay ? replay() : device.readLinearPixel(key, x, y));
        if (light instanceof Light) {
          const intensity = light.intensity;
          const shadow =
            light.castShadow &&
            (light instanceof PointLight ||
              light instanceof SpotLight ||
              light instanceof DirectionalLight)
              ? light.shadow
              : undefined;
          const strength = shadow?.intensity;
          const baked = prepared.baked?.light === light ? prepared.baked.live : undefined;
          const live = baked?.clone();
          // Three submits each texture copy before yielding. Restore the display state before awaiting any read.
          try {
            light.intensity = 0;
            reads.push(replay());
            light.intensity = intensity;
            if (shadow || baked) {
              if (shadow) shadow.intensity = 0;
              // A constant live weight of one disables the baked remainder, including its distance fade.
              baked?.set(0, 0, 1);
              reads.push(replay());
            }
          } finally {
            light.intensity = intensity;
            if (shadow && strength !== undefined) shadow.intensity = strength;
            if (baked && live) baked.copy(live);
          }
        }
      } finally {
        scene.restoreRoots();
        if (!(renderer instanceof WebGLRenderer) && (capture.report.overlay || light))
          renderer.updateFrame(0);
      }
      const preview =
        pixel!.shadowMap &&
        row?.shadow === "mapped" &&
        // A retained map can belong to another view when this one has no receivers.
        capture.report.shadows.some((shadow) => sameSpatialLight(shadow, row)) &&
        (light instanceof PointLight || light instanceof SpotLight)
          ? readShadowPreview(device, light)
          : undefined;
      const [[color, withoutLight, withoutShadow], shadowMap] = await Promise.all([
        Promise.all(reads),
        preview,
      ]);
      if (!current() || !device.available || device.renderer !== renderer)
        throw new Error("Lighting view changed during readback");
      return {
        encoding: "linear",
        color: color!,
        withoutLight,
        withoutShadow,
        shadowMap,
        reference,
        light: row && spatialLightId(row),
      };
    } catch (error) {
      // A later control draw can fail synchronously after a prior read has started.
      await Promise.allSettled(reads);
      throw error;
    }
  }
  capture.sample(sample().finally(() => device.release(controls)));
}
