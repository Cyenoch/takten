import type { Camera, DepthTexture, Material, Matrix4 } from "three";
import { spatialDepthGLSL } from "./depth";

export interface ParticleShader {
  readonly flipbook?: { cols: number; rows: number; blend: boolean };
  readonly centerline?: boolean;
  readonly normal?: boolean;
  readonly billboard?: "camera" | "velocityStretched";
  readonly stretchScale?: number;
  readonly minLength?: number;
  readonly softDepthRange?: number;
}

export type BindParticleDepth = (camera: Camera, depth?: DepthTexture) => void;
export const particleDepth = new WeakMap<Material, BindParticleDepth>();

export function installParticleGL(material: Material, particle: ParticleShader) {
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey() + "/particle/" + JSON.stringify(particle);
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
      shader.vertexShader =
        "attribute float tkParticleFrame; varying highp float tkFrame;\n" +
        shader.vertexShader.replace(
          "#include <uv_vertex>",
          "#include <uv_vertex>\n tkFrame = tkParticleFrame;",
        );
      shader.fragmentShader =
        `precision highp float;
        varying highp float tkFrame;
        vec2 tkTile(float frame, vec2 uv, vec2 inset) {
          vec2 grid = vec2(${cols}., ${rows}.);
          vec2 cell = vec2(mod(frame, grid.x), grid.y - 1. - floor(frame / grid.x));
          return cell / grid + clamp(uv / grid, inset, 1. / grid - inset);
        }
      ` +
        shader.fragmentShader.replace(
          "#include <map_fragment>",
          `
        float tkCursor = clamp(tkFrame, 0., ${max}.);
        float tkFirst = floor(tkCursor);
        vec2 tkInset = 0.5 / vec2(textureSize(map, 0));
        vec4 tkTileColor = textureLod(map, tkTile(tkFirst, vMapUv, tkInset), 0.);
        ${
          blend
            ? `
          float tkNext = min(tkFirst + 1., ${max}.);
          tkTileColor = mix(tkTileColor, textureLod(map, tkTile(tkNext, vMapUv, tkInset), 0.), fract(tkCursor));
        `
            : ""
        }
        diffuseColor *= tkTileColor;
      `,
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
