import {
  DepthTexture,
  Mesh,
  NoBlending,
  OrthographicCamera,
  PlaneGeometry,
  PointLight,
  RedFormat,
  RenderTarget,
  ShaderMaterial,
  WebGLRenderer,
  WebGLRenderTarget,
  type SpotLight,
} from "three";
import { copyDepth } from "./casterCache";
import type { SpatialDevice } from "./device";

// One RGBA row fits a WebGPU copy row exactly.
const size = 64;

function previewGL(depth: DepthTexture, ratio: number, reversed: boolean, cube: boolean) {
  return new ShaderMaterial({
    uniforms: {
      image: { value: depth },
      ratio: { value: ratio },
      reversed: { value: reversed },
      cubeFace: { value: cube },
    },
    vertexShader: `varying vec2 coord;
      void main() {
        coord = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }`,
    fragmentShader: `precision highp float;
      uniform highp sampler2D image;
      uniform float ratio;
      uniform bool reversed;
      uniform bool cubeFace;
      varying vec2 coord;
      void main() {
        // Choose the texel before flipping. WebGL reads bottom up and uses the opposite cube up axis.
        ivec2 extent = textureSize(image, 0);
        ivec2 pixel = ivec2(coord * vec2(extent));
        if (cubeFace) pixel.x = extent.x - 1 - pixel.x;
        else pixel.y = extent.y - 1 - pixel.y;
        float raw = texelFetch(image, pixel, 0).r;
        float z = reversed ? raw : 1.0 - raw;
        gl_FragColor = vec4(z / (z * (1.0 - ratio) + ratio), 0.0, 0.0, 1.0);
      }`,
  });
}

/** Sample the selected projection after replay, before another camera can replace it. */
export async function readShadowPreview(device: SpatialDevice, light: PointLight | SpotLight) {
  const { camera, map } = light.shadow;
  if (!map?.depthTexture) return;
  const { renderer } = device;
  const gl = renderer instanceof WebGLRenderer;
  const cube = light instanceof PointLight;
  // Copy a full layer into a non-comparison depth texture. Keep the live map's sampler intact.
  const depthTexture = new DepthTexture(map.width, map.height, map.depthTexture.type);
  const depth = gl
    ? new WebGLRenderTarget(map.width, map.height, { format: RedFormat, depthTexture })
    : new RenderTarget(map.width, map.height, { count: 0, depthTexture });
  const output = new WebGLRenderTarget(size, size, { depthBuffer: false });
  const create = device.createShadowPreview ?? previewGL;
  const material = create(depthTexture, camera.near / camera.far, camera.reversedDepth, cube);
  material.blending = NoBlending;
  material.depthWrite = material.depthTest = false;
  const plane = new Mesh(new PlaneGeometry(2, 2), material);
  const lens = new OrthographicCamera(-1, 1, 1, -1, 0, 2);
  lens.position.z = 1;
  const reads: Promise<ArrayLike<number>>[] = [];
  try {
    device.enter();
    try {
      const count = cube ? 6 : 1;
      for (let face = 0; face < count; face++) {
        // WebGPU's point shadow renders -X first. Publish +X, -X, +Y, -Y, +Z, -Z.
        const layer = cube && !gl && face < 2 ? 1 - face : face;
        copyDepth(renderer, map, layer, depth, 0);
        renderer.setRenderTarget(output);
        renderer.render(plane, lens);
        reads.push(
          gl
            ? renderer.readRenderTargetPixelsAsync(
                output,
                0,
                0,
                size,
                size,
                new Uint8Array(size * size * 4),
              )
            : renderer.readRenderTargetPixelsAsync(output, 0, 0, size, size),
        );
      }
    } finally {
      device.leave();
    }
    const faces = (await Promise.all(reads)).map((pixels) =>
      Array.from({ length: size * size }, (_, i) => pixels[4 * i]!),
    );
    return { size, faces };
  } catch (cause) {
    await Promise.allSettled(reads);
    throw cause;
  } finally {
    plane.geometry.dispose();
    material.dispose();
    depth.dispose();
    output.dispose();
  }
}
