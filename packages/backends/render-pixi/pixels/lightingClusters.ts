import type { AssetRegistry } from "@takten/assets";
import { Camera2D, Camera3D } from "@takten/camera";
import type { EntityId } from "@takten/ecs";
import { Environment3D, Light3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import {
  lightingCandidates,
  RenderTarget2D,
  surfaceHandle,
  targetTexture,
  type SurfaceProgram,
} from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { Mesh, MeshLambertMaterial, MeshStandardMaterial, PlaneGeometry } from "three";
import type { PixiRender } from "../src/index";
import { check } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";
import { capture, compareLighting, mountPanel, rgb } from "./spatialLighting";

declare const TEST_SHADOW_RECEIVER: SurfaceProgram;

function nativeReceiver(geometry: PlaneGeometry) {
  const external = new Mesh(geometry, new MeshLambertMaterial());
  external.material.onBeforeCompile = (shader) => {
    shader.fragmentShader = "#define EXTERNAL_LIGHTS\n" + shader.fragmentShader;
  };
  return external;
}

// Ask the driver about a linked physical program. A helper we own can read it after its draw.
async function checkLightBlocks(s: Scene) {
  const gl = s.canvas.getContext("webgl2")!;
  const helper = new Mesh(new PlaneGeometry(1, 1), new MeshStandardMaterial());
  const external = nativeReceiver(helper.geometry);
  external.position.x = 20;
  helper.position.z = 0.5;
  let grid: number | undefined;
  let rows: number | undefined;
  let mask: number | undefined;
  helper.onAfterRender = () => {
    const program = gl.getParameter(gl.CURRENT_PROGRAM);
    const bytes = (name: string) => {
      const index = gl.getUniformBlockIndex(program, name);
      if (index !== gl.INVALID_INDEX)
        return gl.getActiveUniformBlockParameter(program, index, gl.UNIFORM_BLOCK_DATA_SIZE);
    };
    grid = bytes("TkLocalLights");
    rows = bytes("TkLocalRows");
    const field = gl.getUniformIndices(program, ["tkLocalMasks[0]"])?.[0];
    if (field !== undefined && field !== gl.INVALID_INDEX)
      mask = gl.getActiveUniform(program, field)?.type;
  };
  const detach = (s.render as PixiRender).addSpatialOverlay((scene) => {
    scene.add(helper);
    if (external.visible) scene.add(external);
    return () => scene.remove(helper, external);
  });
  try {
    external.visible = false;
    const plain = await capture(s);
    const limit = gl.getParameter(gl.MAX_UNIFORM_BLOCK_SIZE);
    const error = gl.getError();
    check(
      "WebGL2 uses an unsigned mask and two blocks within the 16 KiB minimum",
      grid === 5504 &&
        rows === 16384 &&
        rows <= limit &&
        mask === gl.UNSIGNED_INT_VEC4 &&
        error === gl.NO_ERROR,
      { grid, rows, mask, limit, error },
    );
    external.visible = true;
    const mixed = await capture(s);
    const limitNative = mixed.diagnostic.spatial!.views[0]!.lighting?.nativeMaterialLightLimit;
    const mixedError = gl.getError();
    check(
      "a custom native light array stays within the compact limit",
      limitNative === 16 && mixedError === gl.NO_ERROR,
      { limitNative, mixedError },
    );
    compareLighting(
      "an external inspector leaves all expanded lamps on managed materials",
      mixed,
      plain,
    );
  } finally {
    detach();
    helper.geometry.dispose();
    helper.material.dispose();
    external.material.dispose();
  }
}

async function checkLocalCoverage() {
  const s = await makeApp(129, 65, { graphics3D: true });
  const { world, render } = s;
  const native = nativeReceiver(new PlaneGeometry(0.018, 0.12));
  native.position.z = 0.005;
  native.receiveShadow = true;
  const detach = (render as PixiRender).addSpatialOverlay((scene) => {
    scene.add(native);
    return () => scene.remove(native);
  });
  try {
    const { eye, panel } = field(s);
    // One centimetre per pixel. The camera is between the wall and the receivers.
    world.set(eye, Transform3D, { z: 0.02 });
    world.set(eye, Camera3D, { height: 0.65, near: 0.005, far: 2 });
    world.set(panel, Transform3D, { x: -0.25, scaleX: 0.5 });
    const custom = world.spawn();
    addTransform3D(world, custom, { x: 0.25, scaleX: 0.5 });
    world.add(custom, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(custom, Surface3D, { shader: surfaceHandle(TEST_SHADOW_RECEIVER) });
    if (render.spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    render.spatial
      .bindUniforms({ world: "game", entity: custom }, TEST_SHADOW_RECEIVER)
      .commit({ uniforms: {} });
    const wall = world.spawn();
    addTransform3D(world, wall, { z: 0.04, scaleX: 0.1, scaleY: 0.1, scaleZ: 0.02 });
    world.add(wall, Primitive3D, { castShadow: true });
    const lamp = world.spawn();
    addTransform3D(world, lamp, { z: 0.08 });
    world.add(lamp, Light3D, { kind: "point", castShadow: true, range: 5, intensity: 0.01 });
    const sample = async () => {
      const image = await capture(s);
      return [62, 64, 66].map((x) => rgb(image, x, 32)[0]);
    };
    for (const kind of ["point", "spot"] as const) {
      world.set(lamp, Light3D, { kind, shadowNear: 0.1, occlusion: "required" });
      const missing = await sample();
      world.setField(panel, Primitive3D, "receiveShadow", false);
      const optOut = await sample();
      world.setField(panel, Primitive3D, "receiveShadow", true);
      world.setField(eye, Environment3D, "shadows", false);
      const disabled = await sample();
      world.setField(eye, Environment3D, "shadows", true);
      world.setField(lamp, Light3D, "occlusion", "optional");
      const optional = await sample();
      world.setField(lamp, Light3D, "shadowNear", 0.01);
      const covered = await sample();
      world.setField(lamp, Light3D, "occlusion", "required");
      const blocked = await sample();
      world.setField(wall, Primitive3D, "castShadow", false);
      const open = await sample();
      world.setField(wall, Primitive3D, "castShadow", true);
      check(
        kind + " shadows respect the near plane on standard, native and managed materials",
        [...missing, ...covered, ...blocked].every((value) => value === 0) &&
          [...open, ...disabled, ...optional].every((value) => value > 0.05) &&
          optOut[0]! > 0.05 &&
          optOut[1] === 0 &&
          optOut[2] === 0,
        { missing, optOut, disabled, optional, covered, blocked, open },
      );
    }
    // Bias shrinks the projected radius from 13.9 to 3.5 cm. Both samples still face the lamp.
    world.setField(wall, Primitive3D, "castShadow", false);
    world.setField(lamp, Light3D, "shadowNormalBias", 0.06);
    const required = await capture(s);
    world.setField(lamp, Light3D, "occlusion", "optional");
    const optional = await capture(s);
    for (const [material, sign] of [
      ["standard", -1],
      ["managed", 1],
    ] as const) {
      const inside = rgb(required, 64 + sign * 2, 32)[0];
      const outside = rgb(required, 64 + sign * 5, 32)[0];
      const direct = rgb(optional, 64 + sign * 5, 32)[0];
      check(
        material + " receives only optional light beyond the spot projection",
        inside > 0.05 && outside === 0 && direct > 0.05,
        { inside, outside, direct },
      );
    }
  } finally {
    detach();
    native.geometry.dispose();
    native.material.dispose();
    s.dispose();
  }
}

// Inspector materials can extend Three's default key and replace their compile hooks between frames.
async function checkNativePrograms(s: Scene) {
  const geometry = new PlaneGeometry(1, 1);
  const left = nativeReceiver(geometry);
  const right = nativeReceiver(geometry);
  left.position.x = -2;
  right.position.x = 2;
  for (const mesh of [left, right]) {
    mesh.receiveShadow = true;
    const key = mesh.material.customProgramCacheKey.bind(mesh.material);
    mesh.material.customProgramCacheKey = () => key() + "/inspector";
  }
  const red: MeshLambertMaterial["onBeforeCompile"] = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <opaque_fragment>",
      "outgoingLight = vec3(1.,0.,0.);\n#include <opaque_fragment>",
    );
  };
  const green: MeshLambertMaterial["onBeforeCompile"] = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <opaque_fragment>",
      "outgoingLight = vec3(0.,1.,0.);\n#include <opaque_fragment>",
    );
  };
  const detach = (s.render as PixiRender).addSpatialOverlay((scene) => {
    scene.add(left, right);
    return () => scene.remove(left, right);
  });
  try {
    const samples = [];
    let savedRed = red;
    let savedKey = right.material.customProgramCacheKey;
    for (const swap of [false, true, false, true]) {
      left.material.onBeforeCompile = swap ? green : savedRed;
      right.material.onBeforeCompile = swap ? red : green;
      if (swap) right.material.customProgramCacheKey = savedKey;
      left.material.needsUpdate = right.material.needsUpdate = true;
      const image = await capture(s);
      if (!swap) {
        savedRed = left.material.onBeforeCompile;
        savedKey = right.material.customProgramCacheKey;
      }
      const a = rgb(image, 48, 32);
      const b = rgb(image, 80, 32);
      const compiled = image.diagnostic.stats.programsCompiled;
      samples.push({ red: swap ? b : a, green: swap ? a : b, compiled });
    }
    check(
      "native inspector materials retain distinct programs and reuse them after swapping hooks",
      samples.every(
        ({ red, green, compiled }, i) =>
          red[0] > 0.9 && red[1] === 0 && green[0] === 0 && green[1] > 0.9 && (i < 2 || !compiled),
      ),
      { samples },
    );
  } finally {
    detach();
    geometry.dispose();
    left.material.dispose();
    right.material.dispose();
  }
}

async function checkSpotEdges() {
  const s = await makeApp(129, 65, { graphics3D: true });
  const { world } = s;
  try {
    const { eye, panel } = field(s);
    const lamp = world.spawn();
    addTransform3D(world, lamp, { z: 1 });
    const green = {
      kind: "point",
      range: 1.25,
      priority: 100,
      color: 0x00ff00,
      intensity: 3,
    } as const;
    world.add(lamp, Light3D, green);
    const others = Array.from({ length: 16 }, () => {
      const red = world.spawn();
      addTransform3D(world, red, { x: 1.5, z: 1 });
      world.add(red, Light3D, { kind: "point", range: 1.25, color: 0xff0000 });
      return red;
    });
    if (BACKEND === "webgl2") {
      // Only the high-priority lamp reaches the center of this native material.
      world.set(panel, Transform3D, { x: 40 });
      await checkNativePrograms(s);
      const external = nativeReceiver(new PlaneGeometry(1, 1));
      const detach = (s.render as PixiRender).addSpatialOverlay((scene) => {
        scene.add(external);
        return () => scene.remove(external);
      });
      try {
        const on = await capture(s, "lighting-native-on");
        world.remove(lamp, Light3D);
        const off = await capture(s, "lighting-native-off");
        world.add(lamp, Light3D, green);
        const back = await capture(s, "lighting-native-back");
        const samples = [on, off, back].map((image) => rgb(image, 64, 32)[1]);
        const view = back.diagnostic.spatial!.views[0]!.lighting;
        check(
          "a native material keeps the highest-priority lamp after reattachment",
          samples[0]! > 0.05 &&
            samples[1] === 0 &&
            samples[2] === samples[0] &&
            view?.nativeMaterialLightLimit === 16 &&
            view.lights.filter((l) => l.decision === "admitted").length === 17,
          { samples, limit: view?.nativeMaterialLightLimit },
        );
      } finally {
        detach();
        external.geometry.dispose();
        external.material.dispose();
      }
    }

    // At distance 3 the two cones have radii 0.975 px and 1.95 px. The diagonal
    // neighbor lies halfway through the wider cone's penumbra.
    world.set(eye, Camera3D, { height: 0.02 });
    world.set(panel, Transform3D, { x: 0, scaleX: 0.05, scaleY: 0.025 });
    world.set(lamp, Transform3D, { z: 3 });
    world.set(lamp, Light3D, { kind: "spot", angle: 0.01, range: 4, intensity: 9 });
    for (const red of others) {
      world.set(red, Transform3D, { x: 0.015, z: 0.005 });
      world.set(red, Light3D, { range: 0.01, intensity: 0.00001 });
    }
    const control = await capture(s, "lighting-wide");
    const reference = rgb(control, 64, 32)[1];
    check(
      "a wide spot lights the axis and its neighbors",
      reference > 0.05 && rgb(control, 66, 32)[1] > 0.05,
      reference,
    );
    const pixel = {
      camera: eye,
      world: "game",
      light: { domain: 0, entity: lamp },
      x: 65,
      y: 33,
    } as const;
    for (const mode of ["auto", "direct", "clustered"] as const) {
      world.set(eye, Environment3D, { localLights: mode });
      for (const castShadow of [false, true]) {
        const label = mode + (castShadow ? "-mapped" : "-plain");
        world.set(lamp, Light3D, { angle: 0.0001, penumbra: 0, castShadow });
        const hard = await capture(s, "lighting-narrow-" + label);
        world.set(lamp, Light3D, { angle: 0.0002, penumbra: 0.5 });
        const soft = await capture(s, "lighting-soft-" + label, { pixel });
        const sample = soft.diagnostic.spatial!.views[0]!.lighting?.pixel;
        const view = hard.diagnostic.spatial!.views[0]!.lighting;
        const source = view?.lights.find((l) => l.entity === lamp);
        const center = rgb(hard, 64, 32)[1];
        const outside = rgb(hard, 65, 32)[1];
        const axis = rgb(soft, 64, 32)[1];
        const edge = rgb(soft, 65, 33)[1];
        const beyond = rgb(soft, 66, 32)[1];
        check(
          label + " resolves a narrow spot axis, soft edge and exterior",
          Math.abs(center - reference) < 0.01 &&
            outside === 0 &&
            Math.abs(axis - reference) < 0.01 &&
            edge > 0.01 &&
            edge < axis * 0.95 &&
            beyond === 0 &&
            sample?.status === "measured" &&
            sample.reference?.cone === "inside" &&
            !!sample.contribution &&
            Math.abs(sample.contribution[1] - edge) < 0.006 &&
            source?.decision === "admitted" &&
            (source.shadow === "mapped") === castShadow &&
            (castShadow || mode !== "clustered" || view?.clusters?.slots.length === 17),
          {
            center,
            outside,
            axis,
            edge,
            beyond,
            source,
            slots: view?.clusters?.slots.length,
            sample,
          },
        );
      }
    }
    for (const red of others) world.destroyImmediate(red);
    await translatedSpots(s, eye, panel, lamp);
  } finally {
    s.dispose();
  }
}

async function translatedSpots(s: Scene, eye: EntityId, panel: EntityId, lamp: EntityId) {
  const { world } = s;
  world.set(eye, Camera3D, { near: 0.01, far: 10 });
  // The camera is between the blocker and the receiver. Only the shadow can darken the panel.
  const blocker = world.spawn();
  addTransform3D(world, blocker, { z: 1.5, scaleX: 0.2, scaleY: 0.2, scaleZ: 0.05 });
  world.add(blocker, Primitive3D, { castShadow: true, visible: false });
  world.add(blocker, Surface3D, { side: "double" });
  for (const [origin, shift, angle, width = 0.2] of [
    [0, 1 / 2048, 0.0001],
    [4096, 1 / 2048, 0.0001],
    [0, 1 / 32768, 0.000008],
    [256, 1 / 32768, 0.000008],
    // At this width the axis can remain lit while the adjacent pixel leaks.
    [256, 1 / 32768, 0.0001],
    // No tilt. Rounding the world-space receiver before projection can miss the map.
    [4096.0002, 0, 0.000008],
    // Even with a correct receiver projection, rounding the caster and the
    // lamp independently can shift the entire blocker beyond this cone.
    [256.0002, -1 / 32768, 0.000008, 0.00002],
  ] as const) {
    const tag = "spot-" + origin + "-" + shift + "-" + angle;
    const x = origin + shift;
    const yaw = -Math.atan(shift / 3);
    world.set(eye, Transform3D, { x, z: 1 });
    world.set(panel, Transform3D, { x });
    world.set(blocker, Transform3D, { x: origin + shift / 2, scaleX: width });
    world.set(lamp, Transform3D, { x: origin, qy: Math.sin(yaw / 2), qw: Math.cos(yaw / 2) });
    world.set(lamp, Light3D, { angle, penumbra: 0, castShadow: false, occlusion: "optional" });
    const plain = await capture(s, tag + "-plain");
    world.set(lamp, Light3D, { castShadow: true, occlusion: "required" });
    const mapped = await capture(s, tag + "-mapped");
    world.set(blocker, Primitive3D, { visible: true });
    const blocked = await capture(s, tag + "-blocked");
    world.set(blocker, Primitive3D, { visible: false });
    const restored = await capture(s, tag + "-restored");
    world.set(blocker, Primitive3D, { visible: true });
    world.set(eye, Environment3D, { shadowCache: false });
    const fresh = await capture(s, tag + "-fresh");
    world.set(eye, Environment3D, { shadowCache: true });
    world.set(blocker, Primitive3D, { visible: false });

    // A shifted cone can leave the center dark but leak onto a neighboring pixel.
    const lit = (image: typeof plain) => image.rgba.filter((v, i) => i % 4 === 1 && v > 0).length;
    const open = [plain, mapped, restored].map(lit);
    const closed = [blocked, fresh].map(lit);
    const center = rgb(plain, 64, 32)[1];
    const projection = mapped.diagnostic.spatial!.views[0]!.lighting?.shadows[0];
    const shadow = blocked.diagnostic.spatial!.views[0]!.lighting?.shadows[0];
    check(
      tag + " lights the axis until the off-camera blocker crosses it",
      center > 0.05 &&
        open.every((count) => count === 1) &&
        closed.every((count) => count === 0) &&
        projection?.entity === lamp &&
        shadow?.entity === lamp &&
        (shadow.draws ?? 0) > 0,
      { center, open, closed, projection, shadow },
    );
    compareLighting(tag + " maps the same narrow cone as direct light", mapped, plain);
    compareLighting(tag + " restores the axis when the blocker leaves", restored, plain);
    compareLighting(tag + " agrees with a fresh shadow", blocked, fresh);
  }
}

async function preparedTarget() {
  const s = await makeApp(128, 80, { graphics3D: true });
  const { world, assets, render } = s;
  try {
    const { eye } = field(s);
    const texture = targetTexture(assets, "portrait");
    world.add(eye, RenderTarget2D, { texture, width: 80, height: 64 });
    world.add(s.camera, Camera2D, { clearColor: 0 });
    s.sprite("target:portrait", 64, 40, 80, 64);
    distribute(s, 72);
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare("startup"));
    const portrait = await capture(s, "lighting-portrait");
    const { stats, spatial } = portrait.diagnostic;
    const lit = portrait.rgba.filter((v, i) => i % 4 !== 3 && v > 45).length;
    check(
      "a prepared named target draws through a 2D sprite on its first frame",
      spatial?.views.length === 1 &&
        spatial.views[0]?.target === texture &&
        stats.programsCompiled === 0 &&
        lit > 100,
      { compiled: stats.programsCompiled, lit, views: spatial?.views.map((v) => v.target) },
    );
  } finally {
    s.dispose();
  }
}

export async function lightingViews() {
  await preparedTarget();
  const s = await makeApp(192, 96, { graphics3D: true, presentationEntities: 16 });
  const { world, assets } = s;
  const live = new Set<number>();
  const stop = s.render.traceResources(({ kind, owner, id }) => {
    if (!owner.startsWith("spatial.surface:") && !owner.startsWith("spatial.instances:")) return;
    if (kind === "create") live.add(id);
    if (kind === "release" || kind === "loss") live.delete(id);
  });
  try {
    const { eye: left, panel } = field(s);
    const receivers = [panel];
    const right = world.spawn();
    addTransform3D(world, right, { x: 1, z: 8 });
    world.set(left, Camera3D, { viewportWidth: 0.625, layerMask: 3 });
    world.add(right, Camera3D, {
      viewportX: 0.625,
      viewportWidth: 0.375,
      layerMask: 5,
      order: -1,
      projection: "orthographic",
      height: 8,
      far: 32,
    });
    world.add(right, Environment3D, { localLights: "auto", toneMapping: "linear" });
    const lamps = distribute(s, 96);
    for (const [i, lamp] of lamps.entries()) {
      world.set(lamp, Light3D, { color: i % 2 ? 0xff0000 : 0x0000ff, layer: 1 + (i % 2) });
    }
    // Only the first, compact camera sees this instanced physical material.
    for (const x of [0, 2]) {
      const inset = world.spawn();
      receivers.push(inset);
      addTransform3D(world, inset, { x, y: -1.6, z: 0.25, scaleZ: 0.1 });
      world.add(inset, Primitive3D, { layer: 2 });
      world.add(inset, Surface3D, { kind: "physical", clearcoat: 0.5 });
    }
    await Effect.runPromise(s.render.prepare("startup"));
    const mixed = await capture(s, "lighting-layouts");
    world.set(right, Camera3D, { order: 0 });
    await Effect.runPromise(s.render.prepare());
    const staged = await capture(s);
    const compiled = [mixed, staged].map((image) => image.diagnostic.stats.programsCompiled);
    const firstViews = mixed.diagnostic.spatial!.views;
    const counts = firstViews.map(
      (view) => view.lighting?.lights.filter((lamp) => lamp.decision === "admitted").length,
    );
    const instanced = firstViews[0]?.batches?.some(
      (batch) => batch.instances === 2 && batch.draws > 0,
    );
    check(
      "prepared compact and clustered cameras reuse their pipelines in both orders",
      compiled.every((n) => n === 0) && counts[0] === 16 && counts[1]! > 16 && instanced === true,
      { compiled, counts, instanced },
    );
    compareLighting("reversing prepared camera layouts preserves both views", staged, mixed);
    world.set(right, Camera3D, { active: false });
    const blue = await capture(s);
    // Assemble the isolated views in the same two rectangles as the split draw.
    const split = (rightImage: typeof blue) => {
      const rgba = blue.rgba.slice();
      for (let y = 0; y < 96; y++) {
        const start = 4 * (y * 192 + 120);
        rgba.set(rightImage.rgba.subarray(start, start + 72 * 4), start);
      }
      return { width: blue.width, rgba };
    };
    world.set(left, Camera3D, { active: false });
    world.set(right, Camera3D, { active: true });
    const compact = await capture(s);
    const warmed = [...live];
    compareLighting("two orthographic cameras keep their own light budgets", mixed, split(compact));
    world.set(right, Camera3D, { active: false });
    world.add(s.camera, Camera2D, { clearColor: 0x00ff00 });
    s.render.requestFrameDiagnostic(undefined, {});
    s.frame();
    const idle = s.render.consumeFrameDiagnostic();
    const flat = (await s.pixels("display")).at(150, 48);
    world.remove(s.camera, Camera2D);
    world.set(right, Camera3D, { active: true });
    const reentered = await capture(s);
    check(
      "a 2D-only frame retires the last spatial view and keeps its warmed programs",
      !!idle &&
        !idle.spatial?.views.length &&
        flat[1] === 255 &&
        reentered.diagnostic.stats.programsCompiled === 0,
      {
        flat,
        views: idle?.spatial?.views.length,
        compiled: reentered.diagnostic.stats.programsCompiled,
      },
    );
    compareLighting("the first returning 3D view restores its own lamps", reentered, compact);
    world.set(right, Camera3D, { active: false });
    world.add(s.camera, Camera2D, { clearColor: 0x00ff00 });
    for (let i = 0; i < 6; i++) s.frame();
    world.remove(s.camera, Camera2D);
    world.set(right, Camera3D, { active: true });
    const resumed = await capture(s);
    check(
      "a longer planar interlude retires the camera without recompiling its live drawables",
      resumed.diagnostic.stats.programsCompiled === 0 &&
        warmed.length > 0 &&
        warmed.length === live.size &&
        warmed.every((id) => live.has(id)),
      { compiled: resumed.diagnostic.stats.programsCompiled, warmed, live: [...live] },
    );
    compareLighting(
      "returning after camera retirement restores the same lit pixels",
      resumed,
      compact,
    );
    world.set(right, Camera3D, { projection: "perspective" });
    world.set(right, Environment3D, { localLights: "clustered" });
    const plain = await capture(s);
    await mountPanel(s, 2);
    const red = await capture(s);
    const gain = rgb(red, 150, 48)[0] - rgb(plain, 150, 48)[0];
    check("the second camera sees indirect red light in its layer", gain > 0.15, gain);
    const reference = split(red);
    world.set(left, Camera3D, { active: true });
    const both = await capture(s, "lighting-split");
    compareLighting("unequal views match isolated cameras", both, reference);
    world.set(right, Camera3D, { order: -1 });
    const reversed = await capture(s, "lighting-reverse");
    compareLighting(
      "reordering perspective and orthographic cameras preserves both images",
      reversed,
      reference,
    );
    const rows = reversed.diagnostic.spatial!.views;
    const channels = [0, 2].map(
      (k) => reversed.rgba.filter((v, i) => i % 4 === k && v > 45).length,
    );
    check(
      "both views exclude the other layer and report their own submitted dimensions",
      channels.every((count) => count > 100) &&
        rows.length === 2 &&
        rows.every(
          ({ camera, lighting }) =>
            lighting?.width === (camera === left ? 120 : 72) &&
            lighting.probes[0]?.decision === (camera === left ? "layer" : "admitted") &&
            lighting.lights.filter((row) => row.decision === "layer").length === 48,
        ),
      {
        channels,
        views: rows.map(({ camera, lighting }) => [
          camera,
          lighting?.width,
          lighting?.probes[0]?.decision,
          lighting?.lights.filter((row) => row.decision === "layer").length,
        ]),
      },
    );
    await s.loseGpu();
    const restored = await capture(s, "lighting-restored");
    compareLighting(
      "first frame after device replacement restores both light tables",
      restored,
      reference,
    );

    const texture = targetTexture(assets, "light-view");
    world.set(right, Camera3D, { viewportX: 0, viewportWidth: 1 });
    world.add(right, RenderTarget2D, { texture, width: 64, height: 64 });
    s.sprite("target:light-view", 156, 48, 64, 64, 3);
    await Effect.runPromise(assets.whenLoaded());
    const target = await capture(s, "lighting-target");
    world.set(right, RenderTarget2D, { everyFrames: 0 });
    world.set(right, Camera3D, { layerMask: 3 });
    const held = await capture(s);
    compareLighting("a held target retains its lighting as its camera changes", held, target);
    const heldView = held.diagnostic.spatial!.views.find((view) => view.target === texture);
    check(
      "a held target reports no new lighting work",
      heldView?.refreshed === false && !heldView.lighting && heldView.draws === 0,
      heldView ?? null,
    );
    world.set(right, RenderTarget2D, { everyFrames: 1 });
    const refreshed = await capture(s, "lighting-refreshed");
    const redPixels = (picture: typeof target) =>
      picture.rgba.filter((v, i) => i % 4 === 0 && v > 45).length;
    check(
      "refreshing the target replaces the old red lights with blue",
      redPixels(target) > 100 &&
        redPixels(refreshed) === 0 &&
        refreshed.rgba.some((v, i) => i % 4 === 2 && Math.floor(i / 4) % 192 > 120 && v > 45),
      [redPixels(target), redPixels(refreshed)],
    );
    world.set(left, Camera3D, { active: false });
    world.set(right, Camera3D, { active: false });
    s.frame();
    const cached = live.size;
    for (const id of receivers) world.destroyImmediate(id);
    s.frame();
    check(
      "removing the paused receivers releases their materials and instance buffers",
      cached > 0 && !live.size,
      { cached, live: [...live] },
    );
    const unavailable = assets.declare("texture", "target:unloaded-periodic");
    const ready = Promise.withResolvers<void>();
    const detach = (assets as AssetRegistry).deferLoad(
      unavailable,
      Effect.promise(() => ready.promise),
    );
    world.set(right, Camera3D, { active: true });
    world.set(right, RenderTarget2D, { texture: unavailable, everyFrames: 4 });
    world.set(left, Camera3D, { active: true });
    for (const x of [-1, 1]) {
      const box = world.spawn();
      addTransform3D(world, box, { x });
      world.add(box, Primitive3D);
      world.add(box, Surface3D, { kind: "physical", clearcoat: 0.5 });
    }
    s.frame();
    const allocated = live.size;
    world.remove(left, Camera3D);
    for (let i = 0; i < 4; i++) s.frame();
    check(
      "an unloaded periodic target cannot retain drawables from a removed canvas camera",
      allocated > 0 &&
        !live.size &&
        assets.status(unavailable).state === "pending" &&
        !s.render.displayedTarget(unavailable) &&
        s.render.targetViews.some((row) => row.texture === unavailable),
      { allocated, live: [...live], status: assets.status(unavailable).state },
    );
    ready.resolve();
    detach();
    await Effect.runPromise(assets.whenLoaded([unavailable]));
    s.frame();
    check(
      "the periodic camera acquires its own drawables when its texture is ready",
      s.render.displayedTarget(unavailable)?.camera === right && live.size > 0,
      { live: [...live] },
    );
  } finally {
    stop();
    s.dispose();
  }
}

export function field(s: Scene) {
  const { world, render } = s;
  world.remove(s.camera, Camera2D);
  render.setQuality("high");
  const eye = world.spawn();
  addTransform3D(world, eye, { z: 8 });
  world.add(eye, Camera3D, {
    projection: "orthographic",
    height: 8,
    fovY: 2 * Math.atan(0.5),
    far: 32,
  });
  world.add(eye, Environment3D, { localLights: "clustered", toneMapping: "linear" });
  const panel = world.spawn();
  addTransform3D(world, panel, { scaleX: 16, scaleY: 10 });
  world.add(panel, Primitive3D, { kind: "plane", receiveShadow: true });
  world.add(panel, Surface3D);
  return { eye, panel };
}

export function distribute(s: Scene, count: number, dense = false) {
  const { world } = s;
  // Interleave the rows so that even the first few lights span the whole view.
  return Array.from({ length: count }, (_, i) => {
    const light = world.spawn();
    const x = ((i % 16) - 7.5) * 0.74;
    const y = (((i * 7 + Math.floor(i / 16)) % 16) - 7.5) * 0.46;
    addTransform3D(world, light, { x, y, z: 0.8 + (i % 3) * 0.15 });
    world.add(light, Light3D, {
      kind: i % 3 === 1 ? "spot" : "point",
      angle: 0.73,
      penumbra: 0.4,
      priority: count - i,
      color: [0xff381b, 0x218eff, 0x63dd22, 0xeb20c8][i % 4],
      range: dense ? 30 : 1.9,
      intensity: dense ? 0.1 : 0.58,
    });
    return light;
  });
}

export async function lightingClusters() {
  await (await import("./lightingDepth")).lightingDepth();
  await checkLocalCoverage();
  await checkSpotEdges();
  const s = await makeApp(128, 80, { graphics3D: true });
  const { world, render } = s;
  try {
    const { eye } = field(s);
    if (render.spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    // A custom solid and a transparent surface share the changing light list with a matte panel.
    const custom = world.spawn();
    addTransform3D(world, custom, { x: -2, y: -1.3, z: 0.4, scaleX: 2, scaleY: 2 });
    world.add(custom, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(custom, Surface3D, { shader: surfaceHandle(TEST_SHADOW_RECEIVER) });
    render.spatial
      .bindUniforms({ world: "game", entity: custom }, TEST_SHADOW_RECEIVER)
      .commit({ uniforms: {} });
    const glass = world.spawn();
    addTransform3D(world, glass, { x: 2.3, y: 1.3, z: 0.35, scaleX: 2.5, scaleY: 2.5 });
    world.add(glass, Primitive3D, { kind: "sphere", castShadow: true });
    world.add(glass, Surface3D, {
      kind: "physical",
      alphaMode: "blend",
      opacity: 0.55,
      clearcoat: 0.5,
    });

    // Co-located lamps give the same direct light as two emitters. Their total red and
    // green power stay fixed across word boundaries. A lower priority blue lamp must lose.
    await Effect.runPromise(render.prepare("startup"));
    const dark = await capture(s, "lighting-zero");
    const spot = world.spawn();
    addTransform3D(world, spot, { z: 2 });
    world.add(spot, Light3D, {
      kind: "spot",
      color: 0x00ff00,
      range: 6,
      angle: 0.55,
      intensity: 3,
    });
    const single = await capture(s, "lighting-one");
    const center = (40 * 128 + 64) * 4;
    check(
      "a prepared zero-light field admits one finite spot inside its cone",
      dark.diagnostic.stats.programsCompiled === 0 &&
        single.diagnostic.stats.programsCompiled === 0 &&
        dark.rgba[center + 1] === 0 &&
        single.rgba[center + 1]! > 100 &&
        single.rgba[center + 21 * 4 + 1] === 0,
      {
        first: dark.diagnostic.stats.programsCompiled,
        one: single.diagnostic.stats.programsCompiled,
        center: single.rgba[center + 1],
      },
    );
    const lamps = [];
    let reference;
    for (const count of [2, 8, 9, 16, 17, 31, 32, 33, 64, 96, 256, 257]) {
      const admitted = Math.min(count, 256);
      while (lamps.length < count - 1) {
        const light = world.spawn();
        addTransform3D(world, light, { z: 2 });
        const overflow = lamps.length === 255;
        world.add(light, Light3D, {
          kind: "point",
          range: 6,
          color: overflow ? 0x0000ff : 0xff0000,
          priority: overflow ? -1 : 1,
          intensity: 3,
        });
        lamps.push(light);
      }
      for (let i = 0; i < admitted - 1; i++)
        world.set(lamps[i]!, Light3D, { intensity: 3 / (admitted - 1) });
      const clustered = await capture(
        s,
        count === 256 ? "lighting-dense" : count === 2 ? "lighting-two" : undefined,
      );
      reference ??= clustered;
      const view = clustered.diagnostic.spatial!.views[0]!;
      const { lights, clusters } = view.lighting ?? {};
      const selected = lights?.filter((l) => l.decision === "admitted").length;
      const omitted = lights?.filter((l) => l.decision === "budget").length;
      const centerLights = view.lighting && lightingCandidates(view.lighting, 8, 4).length;
      const color = Array.from(clustered.rgba.slice(center, center + 3));
      check(
        count + " overlapping lamps respect priority and the warmed budget",
        selected === admitted &&
          centerLights === admitted &&
          omitted === count - admitted &&
          color[0]! > 100 &&
          color[1]! > 100 &&
          color[2] === 0 &&
          clustered.diagnostic.stats.programsCompiled === 0 &&
          (count <= 16
            ? view.lighting?.directReason === "few"
            : clusters?.words === Math.ceil(admitted / 32)),
        {
          selected,
          centerLights,
          omitted,
          rgb: color,
          words: clusters?.words,
          directReason: view.lighting?.directReason,
          compiled: clustered.diagnostic.stats.programsCompiled,
        },
      );
      if (count > 2)
        compareLighting(
          count + " overlapping lights equal the two-source reference",
          clustered,
          reference,
        );
      world.set(eye, Environment3D, { localLights: "direct" });
      const direct = await capture(s);
      compareLighting(count + " clustered lights match direct traversal", clustered, direct);
      world.set(eye, Environment3D, { localLights: "clustered" });
      if (count === 256 && BACKEND === "webgl2") await checkLightBlocks(s);
    }
    for (const [tier, mode, limit] of [
      ["low", "clustered", 4],
      ["medium", "clustered", 64],
      ["medium", "direct", 64],
      ["high", "auto", 16],
    ] as const) {
      render.setQuality(tier);
      world.set(eye, Environment3D, { localLights: mode });
      const limited = await capture(s);
      const view = limited.diagnostic.spatial!.views[0]!.lighting;
      const selected = view?.lights.filter((l) => l.decision === "admitted").length;
      const omitted = view?.lights.filter((l) => l.decision === "budget").length;
      const rgb = Array.from(limited.rgba.slice(center, center + 3));
      check(
        tier + " " + mode + " honors the " + limit + "-light limit before shading",
        selected === limit &&
          omitted === 257 - limit &&
          rgb[0]! > 0 &&
          rgb[1] === 0 &&
          rgb[2] === 0,
        { selected, omitted, rgb },
      );
    }
    world.set(eye, Environment3D, { localLights: "clustered" });
    for (const lamp of lamps) world.destroyImmediate(lamp);
    world.destroyImmediate(spot);
    compareLighting("removing every light clears the last mask word", await capture(s), dark);
    for (const count of [1, 8, 9, 16, 17, 32, 33, 64, 96, 256]) {
      const sparse = distribute(s, count);
      let tail;
      if (count === 32 || count === 256) {
        for (const light of sparse)
          world.set(light, Light3D, { kind: "point", color: 0xff0000, intensity: 0.02 });
        // Reused entity slots can change the upload order. Mark the final physical slot.
        const layout = (await capture(s)).diagnostic.spatial!.views[0]!.lighting;
        const index = layout?.clusters?.slots[count - 1];
        tail = sparse.find((e) => index !== undefined && layout?.lights[index]?.entity === e);
        if (!tail) throw new Error("missing final light in the " + count + "-source table");
        world.set(tail, Light3D, { color: 0x0000ff, intensity: 1.5 });
        world.set(tail, Transform3D, { x: 0, y: 0, z: 1 });
      }
      const image = await capture(s, tail ? "lighting-bit-" + count : undefined);
      const view = image.diagnostic.spatial!.views[0]!.lighting!;
      const slot = view.clusters?.slots[count - 1];
      const last = slot === undefined ? undefined : view.lights[slot]?.entity;
      const admitted = view.lights.filter((l) => l.decision === "admitted").length;
      const blue = image.rgba[center + 2]!;
      check(
        "a sparse " + count + "-light field uses every slot",
        admitted === count &&
          image.diagnostic.spatial!.views[0]!.selection?.omittedLights === 0 &&
          (count <= 16
            ? view.directReason === "few"
            : view.clusters?.words === Math.ceil(count / 32)) &&
          (tail
            ? blue > 100 && last === tail
            : image.rgba.some((value, i) => i % 4 !== 3 && value > 45)),
        {
          admitted,
          blue,
          words: view.clusters?.words,
          last,
          tail,
          reversedZ: image.diagnostic.spatial!.caps?.reversedZ,
        },
      );
      if (count === 256) {
        const overflow = world.spawn();
        addTransform3D(world, overflow, { z: 1 });
        world.add(overflow, Light3D, { kind: "point", color: 0x00ff00, range: 2, intensity: 5 });
        compareLighting(
          "the lowest-ranked sparse lamp cannot evict slot 255",
          await capture(s),
          image,
        );
        world.destroyImmediate(overflow);
      }
      world.set(eye, Environment3D, { localLights: "direct" });
      const direct = await capture(s);
      compareLighting(count + " sparse lights agree with a full traversal", image, direct);
      world.set(eye, Environment3D, { localLights: "clustered" });
      for (const light of sparse) world.destroyImmediate(light);
    }
    const street = distribute(s, 97);
    // Three sources have disjoint color channels. Their independent layer-off deltas
    // catch a shared mistake in admission that a direct-vs-clustered comparison misses.
    world.set(street[0]!, Transform3D, { x: -8, y: 0, z: 8.5 });
    world.set(street[0]!, Light3D, { range: 0, intensity: 45, color: 0x0000ff, layer: 1 });
    world.set(street[1]!, Light3D, { range: 6, castShadow: true, intensity: 10 });
    world.set(street[1]!, Transform3D, { x: 2.3, y: 1.3, z: 4 });
    world.set(street[2]!, Transform3D, { x: 7.3, y: 1, z: 1 });
    world.set(street[2]!, Light3D, { intensity: 5, color: 0x00ff00, layer: 1 });
    world.set(street[3]!, Transform3D, { x: 0.4, y: 0.4, z: 8.2 });
    world.set(street[3]!, Light3D, { range: 13, intensity: 14, color: 0xff0000, layer: 1 });
    for (const projection of ["orthographic", "perspective"] as const) {
      world.set(eye, Camera3D, { projection });
      const yaw = projection === "orthographic" ? -0.08 : 0.1;
      world.set(eye, Transform3D, {
        x: projection === "orthographic" ? 0 : 0.8,
        qy: Math.sin(yaw / 2),
        qw: Math.cos(yaw / 2),
      });
      world.set(eye, Environment3D, { localLights: "direct" });
      const direct = await capture(s, "lighting-" + projection + "-reference");
      world.set(eye, Environment3D, { localLights: "clustered" });
      const clustered = await capture(s, "lighting-" + projection);
      const view = clustered.diagnostic.spatial!.views[0]!.lighting;
      const candidates = view && lightingCandidates(view, 8, 4).length;
      const directView = direct.diagnostic.spatial!.views[0]!.lighting;
      check(
        projection + " bins the street and keeps the shadowed spot outside the table",
        view?.clusters !== undefined &&
          directView?.mode === "direct" &&
          !directView.clusters &&
          view.mode === "clustered" &&
          candidates !== undefined &&
          candidates < 80 &&
          candidates >= 2 &&
          view.lights.some((l) => l.entity === street[1] && l.shadow === "mapped") &&
          !view.clusters.slots.some((index) => view.lights[index]?.entity === street[1]),
        { candidates, words: view?.clusters?.words, lights: view?.lights.length },
      );
      compareLighting(
        projection + " street with near crossings, an offscreen light and one shadow",
        clustered,
        direct,
      );
      world.set(eye, Camera3D, { layerMask: 1 });
      const excluded = await capture(s);
      world.set(eye, Camera3D, { layerMask: 3 });
      const centerOn = rgb(clustered, 64, 40);
      const centerOff = rgb(excluded, 64, 40);
      const near = centerOn[0] - centerOff[0];
      const infinite = centerOn[2] - centerOff[2];
      const edge = rgb(clustered, 126, 30)[1] - rgb(excluded, 126, 30)[1];
      check(
        projection + " receives the near-plane, unbounded and offscreen lights",
        near > 0.02 && infinite > 0.015 && edge > 0.005,
        { near, infinite, edge },
      );
    }
  } finally {
    s.dispose();
  }
}
