import {
  BufferGeometry,
  Matrix3,
  Mesh,
  PerspectiveCamera,
  ShaderMaterial,
  type Texture,
  type Camera,
  type Material,
  type Scene,
} from "three";

// A pixel at the optical axis spans 2 / (projection * pixels) radians.
// An explicit level avoids the discontinuous longitude derivative at ±π.
export function skyMip(sky: Texture | null, camera: Camera, width: number, height: number) {
  if (!sky || !(camera instanceof PerspectiveCamera)) return 0;
  const p = camera.projectionMatrix.elements;
  const pixels = Math.min(width * p[0], height * p[5]);
  return Math.log2(Math.max(1, Math.max(sky.width, 2 * sky.height) / (Math.PI * pixels)));
}

export function skyRotation(matrix: Matrix3, yaw: number) {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return matrix.set(c, 0, -s, 0, 1, 0, s, 0, c);
}

/** Map normalized screen coordinates (Y up) onto world-space camera rays. */
export function cameraRays(camera: Camera, direction: Matrix3, rays: Matrix3) {
  const p = camera.projectionMatrix.elements;
  if (camera instanceof PerspectiveCamera)
    rays.set(1 / p[0], 0, p[8] / p[0], 0, 1 / p[5], p[9] / p[5], 0, 0, -1);
  else rays.set(0, 0, 0, 0, 0, 0, 0, 0, -1);
  camera.updateWorldMatrix(true, false);
  return direction.setFromMatrix4(camera.matrixWorld).multiply(rays);
}

export const skyGLSL = `
vec3 tkSkyDirection(vec3 ray) {
  vec3 d = normalize(ray);
  if (dot(d.xz, d.xz) < 1e-12) d.xz = vec2(1.0, 0.0);
  return d;
}
`;

export interface SkyShader {
  material: Material & { fog: boolean };
  bind(map: Texture, intensity: number, mip: number): void;
}

function createSkyGL(direction: Matrix3): SkyShader {
  const uniforms = {
    direction: { value: direction },
    panorama: { value: null as Texture | null },
    intensity: { value: 1 },
    mip: { value: 0 },
  };
  const material = new ShaderMaterial({
    uniforms,
    vertexShader: `
uniform mat3 direction;
varying vec3 ray;
void main() {
  vec3 corner = vec3(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 1.0);
  ray = direction * corner;
  #ifdef USE_REVERSED_DEPTH_BUFFER
    gl_Position = vec4(corner.xy, 0.0, 1.0);
  #else
    gl_Position = vec4(corner, 1.0);
  #endif
}`,
    fragmentShader: `precision highp float;
#include <common>
uniform highp sampler2D panorama;
uniform float intensity, mip;
varying vec3 ray;
${skyGLSL}
void main() {
  gl_FragColor = vec4(textureLod(panorama, equirectUv(tkSkyDirection(ray)), mip).rgb * intensity, 1.0);
}`,
  });
  return {
    material,
    bind(map, intensity, mip) {
      uniforms.panorama.value = map;
      uniforms.intensity.value = intensity;
      uniforms.mip.value = mip;
    },
  };
}

/** Three r188 converts an equirectangular scene background to a cached cube on
 * both renderers. Substitute one opaque triangle in the existing scene pass. */
export function createSky(createShader = createSkyGL) {
  const direction = new Matrix3();
  const rays = new Matrix3();
  const shader = createShader(direction);
  const geometry = new BufferGeometry();
  geometry.setDrawRange(0, 3);
  const mesh = new Mesh(geometry, shader.material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -Infinity;
  mesh.layers.enableAll();
  mesh.material.depthWrite = false;
  mesh.material.fog = false;
  mesh.material.toneMapped = false;
  mesh.material.allowOverride = false;
  return {
    attach(scene: Scene, camera: Camera, map: Texture, width: number, height: number) {
      cameraRays(camera, direction, rays);
      direction.premultiply(skyRotation(rays, scene.backgroundRotation.y));
      shader.bind(map, scene.backgroundIntensity, skyMip(map, camera, width, height));
      scene.background = null;
      scene.add(mesh);
      return () => {
        // Context loss can retire the scene during asynchronous compilation.
        if (mesh.parent !== scene) return;
        mesh.removeFromParent();
        scene.background = map;
      };
    },
    dispose() {
      mesh.removeFromParent();
      geometry.dispose();
      shader.material.dispose();
      mesh.dispose();
    },
  };
}
