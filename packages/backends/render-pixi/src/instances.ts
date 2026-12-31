import {
  Buffer,
  BufferUsage,
  Container,
  Geometry,
  Mesh,
  Shader,
  type UniformGroup,
  type BLEND_MODES,
  type TextureSource,
  type TextureStyle,
  type WebGLRenderer,
} from "pixi.js";

import { unitQuad } from "./pass";
import type { Programs } from "./programs";

const FORMATS = {
  1: { format: "float32", words: 1 },
  2: { format: "float32x2", words: 2 },
  4: { format: "float32x4", words: 4 },
  unorm8x4: { format: "unorm8x4", words: 1 },
} as const;

/** Numbers per attribute, or a colour in one 32-bit word, in the order they follow each other in the data. */
export type InstanceLayout = Readonly<Record<string, keyof typeof FORMATS>>;

type Resources = Record<string, UniformGroup | TextureSource | TextureStyle>;

export interface QuadInstances {
  /** Draws from the first quad of the buffer. For another one to start with, see `bindQuadsAt`. */
  readonly geometry: Geometry;
  readonly buffer: Buffer;
  /** 32-bit words of one quad. */
  readonly words: number;
  readonly entries: readonly (readonly [string, keyof typeof FORMATS])[];
  /** Geometries over the same buffer that start at another quad, by that quad. */
  readonly windows: Map<number, { readonly geometry: Geometry; usedAt: number }>;
}

/** Starts of a draw that keep a geometry, and with it a vertex array, of their own. */
const WINDOWS = 64;

function geometryFrom(
  corner: Buffer | Float32Array,
  buffer: Buffer,
  entries: QuadInstances["entries"],
  words: number,
  first: number,
): Geometry {
  const stride = words * 4;
  let offset = first * stride;
  const attributes: Record<string, object> = {};
  for (let i = 0; i < entries.length; i++) {
    const [name, size] = entries[i]!;
    const { format, words: own } = FORMATS[size];
    attributes[name] = { buffer, format, stride, offset, instance: true };
    offset += own * 4;
  }
  return new Geometry({
    attributes: { aPosition: { buffer: corner, format: "float32x2" }, ...attributes },
    topology: "triangle-strip",
  });
}

/** Pixi matches attributes by name: the WGSL inputs are `aPosition`, the corner, and the names of the layout. */
export function quadInstances(layout: InstanceLayout): QuadInstances {
  const buffer = new Buffer({
    data: new Float32Array(0),
    usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
    shrinkToFit: false,
  });
  const entries = Object.entries(layout);
  let words = 0;
  for (let i = 0; i < entries.length; i++) words += FORMATS[entries[i]![1]].words;
  const geometry = geometryFrom(unitQuad(), buffer, entries, words, 0);
  return { geometry, buffer, words, entries, windows: new Map() };
}

/**
 * Binds the quads for a draw that starts with quad `first`. WebGL2 has no `firstInstance`, so where the instanced
 * attributes begin has to be said some other way. Saying it anew before every draw costs a call for each attribute,
 * hundreds in a frame of an interface; a geometry for each start keeps a vertex array that already says it, and
 * binding that is one call. The draws of a frame start where they did in the frame before as long as what is shown
 * keeps its order, so few geometries serve them all.
 */
export function bindQuadsAt(
  webgl: WebGLRenderer,
  quads: QuadInstances,
  shader: Shader,
  first: number,
): void {
  if (first === 0) {
    webgl.geometry.bind(quads.geometry, shader.glProgram);
    return;
  }
  const { windows } = quads;
  const { tick } = webgl;
  let found = windows.get(first);
  if (!found) {
    if (windows.size >= WINDOWS && !dropUnusedWindow(windows, tick)) {
      // More starts in two frames than are kept: this one is said the long way.
      const scratch = scratchOf(quads);
      webgl.geometry.bind(scratch, shader.glProgram);
      pointQuadsAt(webgl, quads, shader, first);
      return;
    }
    found = {
      geometry: geometryFrom(
        quads.geometry.getBuffer("aPosition"),
        quads.buffer,
        quads.entries,
        quads.words,
        first,
      ),
      usedAt: tick,
    };
    windows.set(first, found);
  }
  found.usedAt = tick;
  webgl.geometry.bind(found.geometry, shader.glProgram);
}

/** Frees the room of a start that no draw of this frame or the last has used. False if there is none. */
function dropUnusedWindow(windows: QuadInstances["windows"], tick: number): boolean {
  for (const [first, window] of windows) {
    if (window.usedAt >= tick - 1) continue;
    windows.delete(first);
    window.geometry.destroy(false);
    return true;
  }
  return false;
}

const SCRATCH = -1;

/** A geometry whose attributes are pointed somewhere else before every draw. Never the one of `geometry`. */
function scratchOf(quads: QuadInstances): Geometry {
  let scratch = quads.windows.get(SCRATCH);
  if (!scratch) {
    const geometry = geometryFrom(
      quads.geometry.getBuffer("aPosition"),
      quads.buffer,
      quads.entries,
      quads.words,
      0,
    );
    scratch = { geometry, usedAt: Infinity };
    quads.windows.set(SCRATCH, scratch);
  }
  return scratch.geometry;
}

function pointQuadsAt(
  { gl, buffer }: WebGLRenderer,
  { buffer: data, words, entries }: QuadInstances,
  shader: Shader,
  first: number,
): void {
  const { _attributeData: attributes } = shader.glProgram;
  buffer.bind(data);
  const stride = words * 4;
  let offset = first * stride;
  for (let i = 0; i < entries.length; i++) {
    const [name, size] = entries[i]!;
    const bytes = size === "unorm8x4";
    const location = attributes[name]?.location;
    if (location !== undefined) {
      const type = bytes ? gl.UNSIGNED_BYTE : gl.FLOAT;
      gl.vertexAttribPointer(location, bytes ? 4 : size, type, bytes, stride, offset);
    }
    offset += bytes ? 4 : size * 4;
  }
}

/** Destroys the quads with their buffer and every geometry over it. */
export function destroyQuads(quads: QuadInstances): void {
  for (const { geometry } of quads.windows.values()) geometry.destroy(false);
  quads.windows.clear();
  quads.geometry.destroy(true);
}

const wordViews = new WeakMap<Float32Array | Uint32Array, Int32Array>();

/** Send one span of changed words. The caller reuses its scratch array for subsequent views. */
export function uploadGeometry(
  buffer: Buffer,
  data: Float32Array | Uint32Array,
  activeWords: number,
  viewWords = activeWords,
): void {
  const previous = buffer.data;
  if (previous.length !== viewWords) {
    // Pixi derives bounds and index counts from the views. Reuse storage when a view shrinks.
    const storage =
      previous.buffer.byteLength >= viewWords * 4
        ? previous.buffer
        : new ArrayBuffer(data.byteLength);
    const next =
      data instanceof Float32Array
        ? new Float32Array(storage, 0, viewWords)
        : new Uint32Array(storage, 0, viewWords);
    next.set(data.subarray(0, activeWords));
    buffer.data = next;
    return;
  }

  // Compare raw words: packed colours can represent NaNs and signed zero as floats.
  let words = wordViews.get(data);
  if (!words) {
    words = new Int32Array(data.buffer, data.byteOffset, data.length);
    wordViews.set(data, words);
  }
  const submitted = buffer.dataInt32;
  let first = 0;
  while (first < activeWords && submitted[first] === words[first]) first++;
  if (first === activeWords) return;
  let end = activeWords;
  while (submitted[end - 1] === words[end - 1]) end--;
  submitted.set(words.subarray(first, end), first);
  buffer.update((end - first) * 4, first * 4);
}

/** Quads with their own data each, drawn by one call. Its buffer grows and is reused every frame. */
export class InstancedQuads {
  readonly mesh: Mesh<Geometry, Shader>;
  readonly shader: Shader;
  private readonly quads: QuadInstances;

  constructor(programs: Programs, layout: InstanceLayout, resources: Resources) {
    this.quads = quadInstances(layout);
    this.shader = new Shader({ ...programs, resources });
    this.mesh = new Mesh({ geometry: this.quads.geometry, shader: this.shader });
  }

  set(data: Float32Array, count: number, blend: BLEND_MODES): void {
    // Instance count controls the draw, so retain the whole pool as the active count changes.
    const { buffer, words } = this.quads;
    uploadGeometry(buffer, data, count * words, Math.max(buffer.data.length, data.length));
    this.quads.geometry.instanceCount = count;
    this.mesh.blendMode = blend;
  }

  destroy(): void {
    this.mesh.destroy();
    destroyQuads(this.quads);
    this.shader.destroy();
  }
}

/** Shows the first `count` meshes of a pool, creating what is missing. */
export function pooled<T extends { readonly mesh: Container }>(
  pool: T[],
  root: Container,
  count: number,
  create: () => T,
): void {
  while (pool.length < count) {
    const item = create();
    pool.push(item);
    root.addChild(item.mesh);
  }
  pool.forEach((item, i) => {
    item.mesh.visible = i < count;
  });
}
