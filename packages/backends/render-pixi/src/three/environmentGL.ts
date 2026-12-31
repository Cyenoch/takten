import {
  BackSide,
  BoxGeometry,
  CubeCamera,
  LinearMipmapLinearFilter,
  LinearSRGBColorSpace,
  Mesh,
  NoBlending,
  PMREMGenerator,
  ShaderChunk,
  ShaderMaterial,
  UnsignedByteType,
  WebGLCubeRenderTarget,
  type Texture,
  type WebGLRenderer,
} from "three";
import type { EnvironmentFilter } from "./environmentMaps";

/** r188's PMREMGenerator always allocates an RGBA16F intermediate, even for an RGBA8 destination. */
export function environmentFilterGL(
  renderer: WebGLRenderer,
  halfFloat: boolean,
): EnvironmentFilter<WebGLCubeRenderTarget> {
  if (halfFloat) return new PMREMGenerator(renderer);

  // Integrate GGX directly from the bounded panorama on WebGL2 without float color attachments.
  const map = { value: null as Texture | null };
  const roughness = { value: 0 };
  const material = new ShaderMaterial({
    name: "Radiance8",
    uniforms: { panorama: map, roughness },
    side: BackSide,
    depthTest: false,
    depthWrite: false,
    blending: NoBlending,
    vertexShader: ShaderChunk.cube_vert,
    fragmentShader: `precision highp float;
#include <common>
varying vec3 vWorldDirection;
uniform highp sampler2D panorama;
uniform float roughness;
void main() {
  vec3 n = normalize(vWorldDirection);
  if (roughness == 0.0) {
    gl_FragColor = vec4(textureLod(panorama, equirectUv(n), 0.0).rgb, 1.0);
    return;
  }
  vec3 axis = abs(n.y) < 0.999 ? vec3(0,1,0) : vec3(1,0,0);
  vec3 t = normalize(cross(axis, n)), b = cross(n, t);
  vec3 sum = vec3(0);
  float weight = 0.0;
  float alpha2 = pow4(roughness);
  for (int i = 0; i < 64; ++i) {
    float xi = (float(i) + 0.5) / 64.0;
    float phi = float(i) * 2.39996323;
    float c = sqrt((1.0 - xi) / (1.0 + (alpha2 - 1.0) * xi));
    vec3 h = n * c + (t * cos(phi) + b * sin(phi)) * sqrt(max(0.0, 1.0 - c*c));
    vec3 ray = reflect(-n, h);
    float w = max(0.0, dot(n, ray));
    sum += w * textureLod(panorama, equirectUv(ray), 0.0).rgb;
    weight += w;
  }
  gl_FragColor = vec4(sum / max(weight, 1e-5), 1.0);
}`,
  });
  const mesh = new Mesh(new BoxGeometry(5, 5, 5), material);
  return {
    fromEquirectangular(source, previous) {
      const target =
        previous ??
        new WebGLCubeRenderTarget(128, {
          depthBuffer: false,
          colorSpace: LinearSRGBColorSpace,
          type: UnsignedByteType,
          minFilter: LinearMipmapLinearFilter,
          generateMipmaps: false,
        });
      if (!previous) {
        const levels: { width: number; height: number }[] = target.texture.mipmaps;
        for (let size = target.width; size >= 8; size >>= 1)
          levels.push({ width: size, height: size });
        target.texture.isPMREMTexture = true;
      }
      map.value = source;
      const eye = new CubeCamera(1, 10, target);
      const last = target.texture.mipmaps.length - 1;
      try {
        for (let lod = 0; lod <= last; lod++) {
          const size = target.width >> lod;
          roughness.value = PMREMGenerator.lodToRoughness(lod, last);
          target.viewport.set(0, 0, size, size);
          eye.activeMipmapLevel = lod;
          eye.update(renderer, mesh);
        }
        return target;
      } catch (error) {
        if (!previous) target.dispose();
        throw error;
      } finally {
        map.value = null;
      }
    },
    dispose() {
      mesh.geometry.dispose();
      mesh.material.dispose();
      mesh.dispose();
    },
  };
}
