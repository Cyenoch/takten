import type { Result } from "./results";

/** Longer than what 16 bits can square: 300² is more than 65504. */
const LENGTH = 300;

const VERTEX = `#version 300 es
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0;
  gl_Position = vec4(corner, 0.0, 1.0);
}`;

const fragment = (precision: "highp" | "mediump") => `#version 300 es
precision ${precision} float;
uniform vec2 offset;
out vec4 color;
void main() {
  float distance = length(offset);
  color = vec4(distance / ${LENGTH * 2}.0, 0.0, 0.0, 1.0);
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type) as WebGLShader;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`the shader does not compile: ${gl.getShaderInfoLog(shader)}`);
  }
  return shader;
}

/** What a fragment shader with that precision makes of a distance of 300, and what it should be. */
function shadedLength(gl: WebGL2RenderingContext, precision: "highp" | "mediump"): number {
  const program = gl.createProgram() as WebGLProgram;
  const shaders = [
    compile(gl, gl.VERTEX_SHADER, VERTEX),
    compile(gl, gl.FRAGMENT_SHADER, fragment(precision)),
  ];
  for (const shader of shaders) gl.attachShader(program, shader);
  gl.linkProgram(program);
  gl.useProgram(program);
  gl.uniform2f(gl.getUniformLocation(program, "offset"), LENGTH, 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const pixel = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  for (const shader of shaders) gl.deleteShader(shader);
  gl.deleteProgram(program);
  return ((pixel[0] as number) / 255) * LENGTH * 2;
}

/** Draws into one pixel beside the picture, and leaves the context as the renderer had it. */
function besideThePicture<T>(gl: WebGL2RenderingContext, draw: () => T): T {
  const program = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
  const vertexArray = gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null;
  const drawTarget = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const readTarget = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const bound = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null;
  const [x, y, width, height] = gl.getParameter(gl.VIEWPORT) as [number, number, number, number];
  const mask = gl.getParameter(gl.COLOR_WRITEMASK) as [boolean, boolean, boolean, boolean];
  const tests = [gl.BLEND, gl.SCISSOR_TEST, gl.STENCIL_TEST, gl.DEPTH_TEST, gl.CULL_FACE];
  const enabled = tests.filter((test) => gl.isEnabled(test));

  const texture = gl.createTexture();
  const target = gl.createFramebuffer();
  const ownArray = gl.createVertexArray();
  try {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.bindVertexArray(ownArray);
    gl.viewport(0, 0, 1, 1);
    gl.colorMask(true, true, true, true);
    for (const test of enabled) gl.disable(test);
    return draw();
  } finally {
    for (const test of enabled) gl.enable(test);
    gl.colorMask(...mask);
    gl.viewport(x, y, width, height);
    gl.bindVertexArray(vertexArray);
    gl.useProgram(program);
    gl.bindTexture(gl.TEXTURE_2D, bound);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawTarget);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readTarget);
    gl.deleteVertexArray(ownArray);
    gl.deleteFramebuffer(target);
    gl.deleteTexture(texture);
  }
}

export function checkGraphics(gl: WebGL2RenderingContext): Result[] {
  const names = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = gl.getParameter(names ? names.UNMASKED_RENDERER_WEBGL : gl.RENDERER) as string;
  const { high, medium } = besideThePicture(gl, () => ({
    high: shadedLength(gl, "highp"),
    medium: shadedLength(gl, "mediump"),
  }));
  // A pixel only tells the length to the next 2 or 3.
  const isRight = (length: number) => Math.abs(length - LENGTH) < 4;
  const bits = (length: number) =>
    isRight(length)
      ? "computes with 32 bits"
      : `overflows with 16 bits: a distance of ${LENGTH} becomes ${length.toFixed(0)}`;
  const error = gl.getError();
  const extensions = [
    "WEBGL_compressed_texture_astc",
    "EXT_color_buffer_float",
    "EXT_color_buffer_half_float",
    "OES_texture_float_linear",
  ];
  return [
    {
      state: error === gl.NO_ERROR ? "PASS" : "FAIL",
      name: "WebGL2",
      text: `${renderer}, ${gl.getParameter(gl.VERSION)}, textures up to ${gl.getParameter(gl.MAX_TEXTURE_SIZE)}${error === gl.NO_ERROR ? "" : `, error ${error}`}`,
    },
    {
      state: isRight(high) ? "PASS" : "FAIL",
      name: "highp",
      text: bits(high),
    },
    {
      state: "INFO",
      name: "mediump",
      text: bits(medium),
    },
    {
      state: "INFO",
      name: "extensions",
      text: extensions.map((name) => `${name} ${gl.getExtension(name) ? "yes" : "no"}`).join(", "),
    },
  ];
}

/** The quarters of `quadrants.png`, from the top left. */
export const QUADRANTS = [
  { x: -1, y: -1, color: [255, 0, 0] },
  { x: 1, y: -1, color: [0, 255, 0] },
  { x: -1, y: 1, color: [0, 0, 255] },
  { x: 1, y: 1, color: [255, 255, 255] },
] as const;

/**
 * Whether the picture on the screen has the colours of the image in the right places. Only right after drawing, when the
 * canvas still has it. The positions are in pixels of the canvas, from its top left.
 */
export function checkPicture(
  gl: WebGL2RenderingContext,
  points: readonly { readonly x: number; readonly y: number; readonly color: readonly number[] }[],
): Result {
  const bound = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  const wrong = points.flatMap(({ x, y, color }) => {
    const pixel = new Uint8Array(4);
    const row = gl.drawingBufferHeight - 1 - Math.round(y);
    gl.readPixels(Math.round(x), row, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    const seen = [...pixel.subarray(0, 3)];
    return seen.every((value, i) => Math.abs(value - (color[i] as number)) < 12)
      ? []
      : [`${color.join(" ")} is ${seen.join(" ")}`];
  });
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, bound);
  return {
    state: wrong.length === 0 ? "PASS" : "FAIL",
    name: "picture",
    text: wrong.length === 0 ? "an image is drawn with the right colours" : wrong.join(", "),
  };
}
