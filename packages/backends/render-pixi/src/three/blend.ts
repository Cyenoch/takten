import { BlendMode, type BlendOptions } from "@takten/render";
import {
  AddEquation,
  AdditiveBlending,
  CustomBlending,
  FramebufferTexture,
  type Camera,
  type Frustum,
  OneFactor,
  OneMinusSrcAlphaFactor,
  OneMinusSrcColorFactor,
  ZeroFactor,
  type Material,
  type Texture,
  type WebGLRenderer,
  type RenderTarget,
  type Scene,
  Mesh,
  DoubleSide,
} from "three";
import { receiverFrustum } from "./casters";

export const destinationMode = new WeakMap<Material, number>();

/** Takten's additive RGB uses a separate coverage equation for alpha. */
export function isAdditive(material: Material) {
  return (
    material.blending === AdditiveBlending ||
    (material.blending === CustomBlending &&
      material.blendEquation === AddEquation &&
      material.blendSrc === OneFactor &&
      material.blendDst === OneFactor)
  );
}

// r188's WebGPU node cache reduces blendDst to zero/nonzero. Separate the
// fog attenuation shader from normal alpha blending on both originals and clones.
export function separateAdditiveProgram(material: Material) {
  if (!isAdditive(material)) return;
  const base = material.customProgramCacheKey.bind(material);
  material.customProgramCacheKey = () => base() + "/additive";
}

/** Three's premultipliedAlpha switch multiplies the outgoing RGB by coverage in the shader. */
export function setBlend(
  material: Material,
  mode: number,
  sourceAlpha: BlendOptions["sourceAlpha"] = "straight",
) {
  if (mode < 0 || mode > BlendMode.Subtract || !Number.isInteger(mode))
    throw new Error("[render-pixi] unsupported blend on " + material.name + ": " + mode);
  material.transparent = true;
  material.depthWrite = false;
  material.depthTest = true;
  material.premultipliedAlpha = sourceAlpha === "straight";
  material.blending = CustomBlending;
  material.blendEquation = material.blendEquationAlpha = AddEquation;
  material.blendSrc = material.blendSrcAlpha = mode === BlendMode.Erase ? ZeroFactor : OneFactor;
  material.blendDst =
    mode === BlendMode.Screen
      ? OneMinusSrcColorFactor
      : mode === BlendMode.Add
        ? OneFactor
        : OneMinusSrcAlphaFactor;
  material.blendDstAlpha = OneMinusSrcAlphaFactor;
  separateAdditiveProgram(material);
  if (mode === BlendMode.Multiply || mode === BlendMode.Subtract) {
    // The shader combines both operands, including destination alpha, before replacement.
    material.blendDst = material.blendDstAlpha = ZeroFactor;
    destinationMode.set(material, mode);
    const base = material.customProgramCacheKey();
    const compile = material.onBeforeCompile;
    material.customProgramCacheKey = () => base + "/blend/" + mode;
    const destination = { value: null as Texture | null };
    destinationInputs.set(material, (image) => {
      destination.value = image;
    });
    material.onBeforeCompile = function (stage, renderer) {
      compile.call(this, stage, renderer);
      stage.uniforms.tkDestination = destination;
      const rgb =
        mode === BlendMode.Multiply
          ? "S.rgb*D.rgb+S.rgb*(1.0-D.a)+D.rgb*(1.0-S.a)"
          : "max(D.rgb-S.rgb,vec3(0.0))";
      stage.fragmentShader =
        "precision highp float;\nuniform highp sampler2D tkDestination;\n" +
        stage.fragmentShader.replace(
          /\}\s*$/u,
          `
        vec4 S=gl_FragColor;
        vec4 D=texelFetch(tkDestination,ivec2(gl_FragCoord.xy),0);
        gl_FragColor=vec4(${rgb},S.a+D.a*(1.0-S.a));
      }`,
        );
    };
  }
}

export const destinationInputs = new WeakMap<Material, (image: Texture) => void>();

export interface DestinationSnapshot {
  readonly texture: Texture;
  copy(): void;
  dispose(): void;
}

export function framebufferSnapshot(
  renderer: WebGLRenderer | import("three/webgpu").WebGPURenderer,
  source: RenderTarget,
): DestinationSnapshot {
  const texture = new FramebufferTexture(source.width, source.height);
  texture.type = source.texture.type;
  return {
    texture,
    copy: () => renderer.copyFramebufferToTexture(texture),
    dispose: () => texture.dispose(),
  };
}

function readsDestination(material: Material) {
  return material.visible && destinationMode.has(material);
}

/** A shadow-only or culled mesh never reaches the camera's color pass. */
export function destinationReaders(scene: Scene, camera: Camera) {
  const meshes: Mesh[] = [];
  let frustum: Frustum | undefined;
  scene.traverseVisible((object) => {
    if (!(object instanceof Mesh)) return;
    const slots = object.material;
    if (!(Array.isArray(slots) ? slots.some(readsDestination) : readsDestination(slots))) return;
    if (!object.layers.test(camera.layers)) return;
    if (object.frustumCulled && !object.intersectsFrustum((frustum ??= receiverFrustum(camera))))
      return;
    for (const material of Array.isArray(slots) ? slots : [slots]) {
      if (!readsDestination(material)) continue;
      if (
        !destinationInputs.has(material) ||
        (material.side === DoubleSide && !material.forceSinglePass)
      )
        throw new Error(
          "[render-pixi] " +
            (material.name || object.userData.entity) +
            " blend requires single-pass destination copy support",
        );
    }
    meshes.push(object);
  });
  return meshes;
}

/** A destination reader is a submission barrier. Take the copy after the preceding span. */
export function bindDestination(
  meshes: Mesh[],
  snapshot: DestinationSnapshot,
  linear: RenderTarget,
) {
  const restore = new Map<Mesh, Mesh["onBeforeRender"]>();
  let copies = 0;
  for (const mesh of meshes) {
    const before = mesh.onBeforeRender;
    restore.set(mesh, before);
    mesh.onBeforeRender = function (...args) {
      before.apply(this, args);
      const bind = destinationInputs.get(args[4]);
      // WebGPU also calls onBeforeRender for shadow casters on depth-only targets.
      if (bind && args[0].getRenderTarget() === linear) {
        snapshot.copy();
        copies++;
        bind(snapshot.texture);
      }
    };
  }
  return () => {
    for (const [mesh, before] of restore) mesh.onBeforeRender = before;
    return copies;
  };
}
