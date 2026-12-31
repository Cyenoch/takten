import {
  Mesh,
  NoBlending,
  OrthographicCamera,
  PlaneGeometry,
  PointLight,
  ShaderMaterial,
  Vector4,
  WebGLRenderer,
  WebGLRenderTarget,
  type SpotLight,
} from "three";
import { shadowSample } from "./shadowAtlas";
import type { ShadowDepth } from "./shadowDepth";
import type { SpatialDevice } from "./device";

// One RGBA row fits a WebGPU copy row exactly.
const size = 64;

function previewGL(atlas: ShadowDepth, ratio: number, reversed: boolean, bounds: Vector4) {
  const material = new ShaderMaterial({
    uniforms: {
      tile: {
        get value() {
          atlas.bindProgram(material);
          return bounds;
        },
      },
      ratio: { value: ratio },
      reversed: { value: reversed },
    },
    vertexShader: `varying vec2 coord;
      void main() {
        coord = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }`,
    fragmentShader: `precision highp float;
      uniform highp sampler2D tkShadowDepth;
      uniform float ratio;
      uniform bool reversed;
      uniform vec4 tile;
      varying vec2 coord;
      void main() {
        ivec2 pixel = ivec2(tile.xy + coord * tile.zw);
        pixel.y = int(2.0 * tile.y + tile.w) - 1 - pixel.y;
        float raw = texelFetch(tkShadowDepth, pixel, 0).r;
        float z = reversed ? raw : 1.0 - raw;
        gl_FragColor = vec4(z / (z * (1.0 - ratio) + ratio), 0.0, 0.0, 1.0);
      }`,
  });
  return material;
}

/** Sample the selected projection after replay, before another camera can replace it. */
export async function readShadowPreview(device: SpatialDevice, light: PointLight | SpotLight) {
  const { camera } = light.shadow;
  const { atlas, bounds } = shadowSample(light);
  if (!atlas) return;
  const { renderer } = device;
  const gl = renderer instanceof WebGLRenderer;
  const cube = light instanceof PointLight;
  const tile = new Vector4();
  const output = new WebGLRenderTarget(size, size, { depthBuffer: false });
  const ratio = camera.near / camera.far;
  const material = device.createShadowPreview
    ? device.createShadowPreview(atlas.texture, ratio, camera.reversedDepth, tile)
    : previewGL(atlas, ratio, camera.reversedDepth, tile);
  material.blending = NoBlending;
  material.depthWrite = material.depthTest = false;
  const plane = new Mesh(new PlaneGeometry(2, 2), material);
  const lens = new OrthographicCamera(-1, 1, 1, -1, 0, 2);
  lens.position.z = 1;
  const reads: Promise<ArrayLike<number>>[] = [];
  try {
    device.enter();
    try {
      if (gl) atlas.bindSamplers();
      const count = cube ? 6 : 1;
      for (let face = 0; face < count; face++) {
        const { x, y, z, w } = bounds[face]!;
        tile.set(
          x * atlas.side - 0.5,
          y * atlas.side - 0.5,
          (z - x) * atlas.side + 1,
          (w - y) * atlas.side + 1,
        );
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
      if (gl) atlas.unbindSamplers();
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
    output.dispose();
  }
}
