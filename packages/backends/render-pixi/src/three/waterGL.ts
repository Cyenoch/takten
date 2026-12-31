import { DataTexture, RedIntegerFormat, ShaderMaterial, UnsignedIntType } from "three";
import { parallaxShader, reflectionWeightGL } from "./reflectionSampling";
import type { PlaneUniforms } from "./water";
import { waterOpticsGL, waterVertexGL } from "./waterOpticsGL";

const probeNames = [0, 1];
const reflected = `
uniform highp mat4 tkMirrorProjection;
uniform highp vec2 tkMirror;
uniform highp vec4 tkEnvironment;
uniform highp mat3 tkRotation;
uniform highp vec3 tkBackground, tkTint;
uniform highp sampler2D tkPlanar;
uniform highp samplerCube tkSky;
${reflectionWeightGL}
${parallaxShader("glsl")}
${probeNames
  .map(
    (i) => `
uniform highp mat4 tkCapture${i};
uniform highp mat3 tkToLocal${i};
uniform highp vec4 tkExtent${i}, tkParams${i};
uniform highp samplerCube tkProbe${i};`,
  )
  .join("")}
// Alpha marks a valid planar projection. An offset outside it can still have an SSR hit.
vec4 tkIncoming(vec3 position, vec3 ray, vec2 distortion) {
  if (tkMirror.x > 0.0) {
    vec4 clip = tkMirrorProjection * vec4(position, 1.0);
    vec2 uv = clip.xy / max(clip.w, 1e-6) * 0.5 + 0.5 + distortion;
    if (clip.w > 0.0 && all(greaterThanEqual(uv, vec2(0.0))) && all(lessThanEqual(uv, vec2(1.0))))
      return vec4(textureLod(tkPlanar, uv, tkMirror.y).rgb, 1.0);
  }
  float rough = tkEnvironment.z * (2.0 - tkEnvironment.z);
  float exterior = 1.0;
  vec3 incoming = vec3(0.0);
  ${probeNames
    .map(
      (i) => `
  if (tkParams${i}.x > 0.0) {
    vec3 p = (tkCapture${i} * vec4(tkPosition, 1.0)).xyz;
    float weight = exterior * tkReflectionWeight(tkToLocal${i} * p, tkExtent${i}, tkParams${i}.y);
    vec3 direction = tkBoxRay(p, mat3(tkCapture${i}) * ray, tkToLocal${i}, tkExtent${i}.xyz, tkParams${i}.y);
    incoming += textureLod(tkProbe${i}, direction, tkParams${i}.z * rough).rgb * (tkParams${i}.x * weight);
    exterior -= weight;
  }`,
    )
    .join("")}
  vec3 direction = tkRotation * (vec4(ray, 0.0) * viewMatrix).xyz;
  vec3 sky = tkEnvironment.x > 0.0
    ? textureLod(tkSky, direction, tkEnvironment.y * rough).rgb * tkEnvironment.x : tkBackground;
  return vec4(incoming + exterior * sky, 0.0);
}
`;

export function planeGL(inputs: PlaneUniforms) {
  const uniforms: ShaderMaterial["uniforms"] = {
    tkMirrorProjection: { value: inputs.mirrorProjection },
    tkMirror: { value: inputs.mirror },
    tkRotation: { value: inputs.rotation },
    tkEnvironment: { value: inputs.environment },
    tkBackground: { value: inputs.background },
    tkTint: { value: inputs.tint },
    tkPlanar: {
      get value() {
        return inputs.planar ?? null;
      },
    },
    tkSky: {
      get value() {
        return inputs.sky ?? null;
      },
    },
  };
  for (const [i, probe] of inputs.probes.entries()) {
    uniforms["tkProbe" + i] = {
      get value() {
        return probe.cube ?? null;
      },
    };
    uniforms["tkCapture" + i] = { value: probe.capture };
    uniforms["tkToLocal" + i] = { value: probe.toLocal };
    uniforms["tkExtent" + i] = { value: probe.extent };
    uniforms["tkParams" + i] = { value: probe.params };
  }
  const water = inputs.water;
  if (water) {
    // A usampler2D must also have an integer image when this view needs no hierarchy.
    const empty = new DataTexture(new Uint32Array(1), 1, 1, RedIntegerFormat, UnsignedIntType);
    empty.needsUpdate = true;
    const material = new ShaderMaterial({
      name: "Water3D",
      uniforms: {
        ...uniforms,
        tkWaves: { value: water.waves },
        tkPhases: { value: water.phase },
        tkBasis: { value: water.basis },
        tkInverse: { value: water.inverse },
        tkProject: { value: water.project },
        tkTrace: { value: water.trace },
        tkDomain: { value: water.domain },
        tkRipples: {
          get value() {
            return water.ripple ?? null;
          },
        },
        tkSurface: {
          get value() {
            return water.surface ?? null;
          },
        },
        tkOdd: {
          get value() {
            return water.odd ?? empty;
          },
        },
        tkEven: {
          get value() {
            return water.even ?? empty;
          },
        },
        tkOptics: { value: water.optics },
        tkDetail: { value: water.detail },
        tkAbsorption: { value: water.absorption },
        tkScatter: { value: water.scatter },
        tkFoamParams: { value: water.foam },
        tkSun: { value: water.sun },
        tkRadiance: { value: water.radiance },
        tkShadowMatrices: { value: water.shadows.matrices },
        tkTiles: { value: water.shadows.tiles },
        tkSlices: { value: water.shadows.slices },
        tkShadowParams: { value: water.shadows.settings },
        tkAtlas: {
          get value() {
            return water.shadows.texture ?? null;
          },
        },
        tkOpaque: {
          get value() {
            return water.opaque ?? null;
          },
        },
        tkDepth: {
          get value() {
            return water.depth ?? null;
          },
        },
        tkMap: {
          get value() {
            return water.map ?? null;
          },
        },
        tkSecond: {
          get value() {
            return water.second ?? null;
          },
        },
      },
      vertexShader: waterVertexGL,
      fragmentShader: `precision highp float;
varying vec3 tkPosition, tkWorld, tkNormal;
${reflected}
${waterOpticsGL}`,
    });
    material.addEventListener("dispose", () => empty.dispose());
    return material;
  }
  return new ShaderMaterial({
    name: "PlanarReflection3D",
    uniforms,
    vertexShader: `
varying vec3 tkPosition, tkWorld, tkNormal;
void main() {
  tkWorld = (modelMatrix * vec4(position, 1.0)).xyz;
  tkNormal = normalMatrix * normal;
  tkPosition = (modelViewMatrix * vec4(position, 1.0)).xyz;
  gl_Position = projectionMatrix * vec4(tkPosition, 1.0);
}`,
    fragmentShader: `precision highp float;
varying vec3 tkPosition, tkWorld, tkNormal;
${reflected}
void main() {
  vec3 ray = reflect(isOrthographic ? vec3(0.0, 0.0, -1.0) : normalize(tkPosition), normalize(tkNormal));
  gl_FragColor = vec4(tkIncoming(tkWorld, ray, vec2(0.0)).rgb * tkTint, 1.0);
}`,
  });
}
