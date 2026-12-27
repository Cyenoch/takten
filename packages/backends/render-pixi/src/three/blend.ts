import { BlendMode, type BlendOptions } from "@takten/render";
import {
  AddEquation,
  AdditiveBlending,
  CustomBlending,
  OneFactor,
  OneMinusSrcAlphaFactor,
  OneMinusSrcColorFactor,
  ZeroFactor,
  type Material,
  type FramebufferTexture,
  type RenderTarget,
  type Scene,
  Mesh,
  DoubleSide,
} from "three";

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
    const destination = { value: null as FramebufferTexture | null };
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

export const destinationInputs = new WeakMap<Material, (image: FramebufferTexture) => void>();

/** A destination reader is a submission barrier. Take the copy after the preceding span. */
export function destinationReaders(scene: Scene) {
  const meshes: Mesh[] = [];
  scene.traverseVisible((object) => {
    if (!(object instanceof Mesh)) return;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials)
      if (material.visible && destinationMode.has(material)) {
        if (
          !destinationInputs.has(material) ||
          (material.side === DoubleSide && !material.forceSinglePass)
        )
          throw new Error(
            "[render-pixi] " +
              (material.name || object.userData.entity) +
              " blend requires single-pass destination copy support",
          );
        meshes.push(object);
        break;
      }
  });
  return meshes;
}

export function bindDestination(meshes: Mesh[], image: FramebufferTexture, linear: RenderTarget) {
  const restore = new Map<Mesh, Mesh["onBeforeRender"]>();
  for (const mesh of meshes) {
    const before = mesh.onBeforeRender;
    restore.set(mesh, before);
    mesh.onBeforeRender = function (...args) {
      before.apply(this, args);
      const bind = destinationInputs.get(args[4]);
      // WebGPU also calls onBeforeRender for shadow casters on depth-only targets.
      if (bind && args[0].getRenderTarget() === linear) {
        args[0].copyFramebufferToTexture(image);
        bind(image);
      }
    };
  }
  return () => {
    for (const [mesh, before] of restore) mesh.onBeforeRender = before;
  };
}
