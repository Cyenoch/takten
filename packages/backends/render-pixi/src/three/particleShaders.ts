import {
  ShaderChunk,
  type Camera,
  type DepthTexture,
  type Material,
  type Matrix4,
  type Texture,
  type Scene,
} from "three";
import { lightSlot } from "./bakedShadowGL";
import { lightingView } from "./lightingView";
import { spatialDepthGLSL } from "./depth";
import { deblockShader, type Deblock } from "./deblock";

export interface ParticleShader {
  readonly flipbook?: { cols: number; rows: number; blend: boolean };
  readonly flowMap?: number;
  readonly flowStrength?: number;
  readonly smoke?: { wrap: number; forwardScatter: number };
  readonly centerline?: boolean;
  readonly normal?: boolean;
  readonly billboard?: "camera" | "velocityStretched";
  readonly stretchScale?: number;
  readonly minLength?: number;
  readonly softDepthRange?: number;
}

export type BindParticleDepth = (camera: Camera, depth?: DepthTexture) => void;
export const particleDepth = new WeakMap<Material, BindParticleDepth>();

export function installParticleGL(
  material: Material,
  particle: ParticleShader,
  scene: Scene,
  flow?: Texture,
  deblock?: Deblock,
) {
  const filter = particle.flipbook && deblock;
  const compile = material.onBeforeCompile;
  const associate = material.userData.tkAssociateMap;
  const key =
    material.customProgramCacheKey() +
    "/particle/" +
    JSON.stringify(particle) +
    "/" +
    !!associate +
    "/" +
    !!filter;
  material.customProgramCacheKey = () => key;
  const range = particle.softDepthRange;
  const soft = range
    ? {
        tkParticleDepth: { value: null as DepthTexture | null },
        tkParticleInverse: { value: null as Matrix4 | null },
        tkParticleInvRange: { value: 0 },
      }
    : undefined;
  if (range && soft)
    particleDepth.set(material, (camera, depth) => {
      soft.tkParticleDepth.value = depth ?? null;
      soft.tkParticleInverse.value = camera.projectionMatrixInverse;
      soft.tkParticleInvRange.value = depth ? 1 / range : 0;
    });
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    if (particle.flipbook) {
      const { cols, rows, blend } = particle.flipbook;
      const max = cols * rows - 1;
      if (filter) {
        shader.uniforms.tkBlockGrid = { value: filter.grid };
        shader.uniforms.tkInspection = { value: filter.inspection };
      }
      if (flow) shader.uniforms.tkParticleFlow = { value: flow };
      shader.vertexShader =
        "attribute float tkParticleFrame; varying highp float tkFrame;\n" +
        shader.vertexShader.replace(
          "#include <uv_vertex>",
          "#include <uv_vertex>\n tkFrame = tkParticleFrame;",
        );
      shader.fragmentShader =
        `precision highp float;
        ${flow ? "uniform highp sampler2D tkParticleFlow;" : ""}
        varying highp float tkFrame;
        ${filter ? "uniform vec4 tkBlockGrid, tkInspection;\n" + deblockShader("glsl", filter.map, particle.flipbook) : ""}
        vec2 tkTile(float frame, vec2 uv, vec2 inset) {
          vec2 grid = vec2(${cols}., ${rows}.);
          vec2 cell = vec2(mod(frame, grid.x), grid.y - 1. - floor(frame / grid.x));
          return cell / grid + clamp(uv / grid, inset, 1. / grid - inset);
        }
        vec4 tkFrameColor(highp sampler2D sheet, vec2 p) {
          vec4 color = ${filter ? "tkFilter(sheet,p,tkBlockGrid,tkInspection,gl_FragCoord.x)" : "textureLod(sheet, p, 0.)"};
          ${associate ? "color.rgb *= color.a;" : ""}
          return color;
        }
      ` +
        shader.fragmentShader.replace(
          "#include <map_fragment>",
          `
        float tkCursor = clamp(tkFrame, 0., ${max}.);
        float tkFirst = floor(tkCursor);
        vec2 tkInset = 0.5 / vec2(textureSize(map, 0));
        vec2 tkMotion = vec2(0.);
        ${
          flow
            ? `
          vec2 tkFlowInset = 0.5 / vec2(textureSize(tkParticleFlow, 0));
          tkMotion = (textureLod(tkParticleFlow, tkTile(tkFirst, vMapUv, tkFlowInset), 0.).rg * 2. - 1.) * float(${particle.flowStrength ?? 1});
        `
            : ""
        }
        vec4 tkTileColor = tkFrameColor(map, tkTile(tkFirst, vMapUv - tkMotion * fract(tkCursor), tkInset));
        ${
          blend
            ? `
          float tkNext = min(tkFirst + 1., ${max}.);
          tkTileColor = mix(tkTileColor, tkFrameColor(map, tkTile(tkNext, vMapUv + tkMotion * (1. - fract(tkCursor)), tkInset)), fract(tkCursor));
        `
            : ""
        }
        diffuseColor *= tkTileColor;
      `,
        );
    }
    if (particle.smoke) {
      const { wrap, forwardScatter } = particle.smoke;
      const lights = shader.uniforms.directionalLights!;
      const matrices = shader.uniforms.directionalShadowMatrix!;
      shader.uniforms.tkSmokeLight = {
        get value() {
          const view = lightingView(scene);
          return view?.sun
            ? lightSlot(
                scene,
                { light: view.sun, camera: view.camera },
                matrices.value,
                lights.value.length,
              )
            : -1;
        },
      };
      // Replace the primary light's surface reflection after shadow attenuation.
      shader.fragmentShader =
        `precision highp float;
        uniform highp int tkSmokeLight;
      ` +
        shader.fragmentShader
          .replace("#include <lights_fragment_begin>", ShaderChunk.lights_fragment_begin)
          .replace(
            /(getDirectionalLightInfo\( directionalLight, directLight \);[\s\S]*?)(RE_Direct\([^;]+;)/,
            `$1
          if (tkSmokeLight == UNROLLED_LOOP_INDEX) {
            float tkWrap = float(${wrap});
            float tkDiffuse = max(0., dot(geometryNormal, directLight.direction) + tkWrap) / ((1. + tkWrap) * (1. + tkWrap));
            float tkPhase = 1.36 + 1.2 * dot(geometryViewDir, directLight.direction);
            float tkScatter = float(${forwardScatter}) * 0.16 / (tkPhase * sqrt(tkPhase));
            reflectedLight.directDiffuse += directLight.color * material.diffuseColor * (tkDiffuse + tkScatter) * RECIPROCAL_PI;
          } else {
            $2
          }`,
          );
    }
    if (soft) {
      Object.assign(shader.uniforms, soft);
      shader.vertexShader =
        "varying highp float tkParticleZ;\n" +
        shader.vertexShader.replace(
          "#include <project_vertex>",
          "#include <project_vertex>\n tkParticleZ = mvPosition.z;",
        );
      shader.fragmentShader =
        `precision highp float;
        ${spatialDepthGLSL}
        varying highp float tkParticleZ;
        uniform highp sampler2D tkParticleDepth;
        uniform mat4 tkParticleInverse;
        uniform float tkParticleInvRange;
      ` +
        shader.fragmentShader.replace(
          "#include <premultiplied_alpha_fragment>",
          `
        #include <premultiplied_alpha_fragment>
        if (tkParticleInvRange > 0.) {
          vec2 tkXY = gl_FragCoord.xy / vec2(textureSize(tkParticleDepth, 0));
          float tkDepth = texelFetch(tkParticleDepth, ivec2(gl_FragCoord.xy), 0).r;
          vec4 tkSolid = tkParticleInverse * vec4(tkXY * 2. - 1., tkDepthNdc(tkDepth), 1.);
          gl_FragColor *= smoothstep(0., 1., (tkParticleZ - tkSolid.z / tkSolid.w) * tkParticleInvRange);
        }
      `,
        );
    }
    if (particle.centerline) {
      shader.vertexShader =
        "attribute vec4 tkRibbon;\n" +
        shader.vertexShader
          .replace(
            "void main() {",
            `void main() {
          vec3 tkTangent = mat3(viewMatrix) * tkRibbon.xyz;
          vec3 tkEye = isOrthographic ? vec3(0.,0.,1.) : -(modelViewMatrix * vec4(position,1.)).xyz;
          vec3 tkSide = cross(tkTangent, tkEye);
          if (dot(tkSide, tkSide) < 1e-10) {
            vec3 axis = abs(tkTangent.y) < 0.9 ? vec3(0.,1.,0.) : vec3(1.,0.,0.);
            tkSide = cross(tkTangent, axis);
          }
          tkSide = normalize(tkSide);
        `,
          )
          .replace(
            "#include <beginnormal_vertex>",
            `#include <beginnormal_vertex>
          objectNormal = normalize(cross(tkSide, tkTangent)) * mat3(viewMatrix);`,
          )
          .replace(
            "#include <begin_vertex>",
            `#include <begin_vertex>
          transformed += (tkSide * tkRibbon.w) * mat3(viewMatrix);`,
          );
    }
    if (particle.billboard) {
      const stretch = particle.billboard === "velocityStretched";
      if (stretch)
        shader.vertexShader = "attribute vec3 tkParticleVelocity;\n" + shader.vertexShader;
      const axes = stretch
        ? `
        vec2 tkSpeed = (mat3(viewMatrix) * tkParticleVelocity).xy;
        float tkMagnitude = length(tkSpeed);
        vec2 tkUp = tkMagnitude < 0.0001 ? vec2(0., 1.) : tkSpeed / tkMagnitude;
        float tkLength = max(float(${particle.minLength ?? 0}),
          abs(instanceMatrix[1].y) + tkMagnitude * float(${particle.stretchScale ?? 1}));
        tkFacing[0].xy = vec2(tkUp.y, -tkUp.x) * instanceMatrix[0].x;
        tkFacing[1].xy = tkUp * tkLength;`
        : "";
      // Keep Three's projection, normal, shadow and fog chunks on the same transformed basis.
      shader.vertexShader = shader.vertexShader.replace(
        "#include <uv_vertex>",
        `#include <uv_vertex>
        mat4 tkFacing = instanceMatrix;
        ${axes}
        tkFacing[0].xyz = tkFacing[0].xyz * mat3(modelViewMatrix);
        tkFacing[1].xyz = tkFacing[1].xyz * mat3(modelViewMatrix);
        tkFacing[2].xyz = vec3(0., 0., 1.) * mat3(modelViewMatrix);
        #define instanceMatrix tkFacing
        `,
      );
    }
  };
}
