import { mat2d, type Mat2d } from "@takten/math";
import type { PlatformApi as Platform } from "@takten/platform";
import type { DebugShape, View2D } from "@takten/render";
import {
  CanvasSource,
  Container,
  earcut,
  Matrix,
  Texture,
  UniformGroup,
  type Renderer,
  type TextureSource,
} from "pixi.js";

import { InstancedQuads } from "./instances";
import { programs, setTexture, textureResources } from "./programs";

export const Kind = { Line: 0, Circle: 1, Disc: 2, Quad: 3, Glyph: 4 } as const;

/**
 * aFrom: the first two points. aTo: two more points of a quad; the radius of a circle; the size and cell of a glyph,
 * whose second point is its offset in pixels. aPaint: colour, alpha, line width, kind.
 */
const LAYOUT = { aFrom: 4, aTo: 4, aPaint: 4 } as const;
const STRIDE = 12;

/** Cells per row and column of the glyph page, and their size in its pixels. */
export const CELLS = 16;
const CELL = 32;
/** Size of the letters on the page: twice the usual 12 pixels. */
const EM = 24;
const BASELINE = 23;
/** Room to the left of a letter in its cell. */
const GAP = 2;
const LINE_HEIGHT = 1.25;

const VERTEX = `#version 300 es
in vec2 aPosition;
in vec4 aFrom;
in vec4 aTo;
in vec4 aPaint;
uniform mat3 uProjectionMatrix;
layout(std140) uniform debugValues {
  mat3 uView;
};
out vec2 vPoint;
flat out vec4 vColor;
flat out vec3 vShape; // kind, radius, half the line width; of a glyph: kind, cell, size of the cell in pixels

vec2 place(vec2 p) {
  return (uView * vec3(p, 1.0)).xy;
}

void main() {
  int kind = int(aPaint.w);
  int rgb = int(aPaint.x);
  vColor = vec4(vec3(rgb >> 16, (rgb >> 8) & 255, rgb & 255) / 255.0, aPaint.y);
  vec2 at = place(aFrom.xy);
  float width = aPaint.z;
  vPoint = vec2(0.0);
  vShape = vec3(float(kind), 0.0, width / 2.0);
  if (kind == ${Kind.Line}) {
    vec2 to = place(aFrom.zw);
    float span = length(to - at);
    // Half a width longer at both ends, which closes the corners of paths.
    vec2 along = (span > 0.0 ? (to - at) / span : vec2(1.0, 0.0)) * width / 2.0;
    at = mix(at - along, to + along, aPosition.x) + vec2(-along.y, along.x) * (aPosition.y * 2.0 - 1.0);
  } else if (kind == ${Kind.Circle} || kind == ${Kind.Disc}) {
    vShape.y = aTo.x * length(uView[0].xy);
    vPoint = (aPosition * 2.0 - 1.0) * (vShape.y + width / 2.0 + 1.0);
    at += vPoint;
  } else if (kind == ${Kind.Quad}) {
    at = aPosition.y < 0.5
      ? (aPosition.x < 0.5 ? at : place(aFrom.zw))
      : (aPosition.x < 0.5 ? place(aTo.zw) : place(aTo.xy));
  } else {
    // Letters between two pixels are hard to read.
    at = floor(at + 0.5) + aFrom.zw;
    // One pixel more on every side, for the border.
    vec2 inCell = aPosition * (aTo.x + 2.0) - 1.0;
    at += inCell;
    vPoint = inCell / aTo.x;
    vShape.yz = aTo.yx;
  }
  gl_Position = vec4((uProjectionMatrix * vec3(at, 1.0)).xy, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec2 vPoint;
flat in vec4 vColor;
flat in vec3 vShape;
uniform sampler2D uGlyphs;
out vec4 finalColor;

float letter(vec2 p) {
  if (p != clamp(p, 0.0, 1.0)) return 0.0;
  vec2 cell = vec2(mod(vShape.y, ${CELLS}.0), floor(vShape.y / ${CELLS}.0));
  return textureLod(uGlyphs, (cell + p) / ${CELLS}.0, 0.0).a;
}

/** The letter with a black border of one pixel, whatever its size. */
vec4 letterWithBorder() {
  float inside = letter(vPoint);
  float covered = inside;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) covered = max(covered, letter(vPoint + vec2(x, y) / vShape.z));
  }
  return vec4(vColor.rgb * inside, covered) * vColor.a;
}

void main() {
  int kind = int(vShape.x + 0.5);
  float away = length(vPoint) - vShape.y;
  float pixel = max(fwidth(away), 1e-4);
  if (kind == ${Kind.Glyph}) {
    finalColor = letterWithBorder();
    return;
  }
  float covered = 1.0;
  if (kind == ${Kind.Circle}) covered = clamp((vShape.z - abs(away)) / pixel + 0.5, 0.0, 1.0);
  if (kind == ${Kind.Disc}) covered = clamp(0.5 - away / pixel, 0.0, 1.0);
  finalColor = vec4(vColor.rgb, 1.0) * vColor.a * covered;
}`;

const viewUniforms = () => ({ uView: { value: new Matrix(), type: "mat3x3<f32>" } }) as const;

interface Glyph {
  readonly cell: number;
  /** Of the size of the letters. */
  readonly advance: number;
}

/** White letters, drawn when they are first needed. */
class GlyphPage {
  readonly source: CanvasSource;
  private readonly context: CanvasRenderingContext2D;
  private readonly glyphs = new Map<string, Glyph>();

  constructor(platform: Pick<Platform, "createCanvas">) {
    const resource = platform.createCanvas(CELLS * CELL, CELLS * CELL);
    const context = resource.getContext("2d");
    if (!context) throw new Error("[render-pixi] this platform has no 2D canvas to draw text with");
    this.context = context;
    this.source = new CanvasSource({ resource });
  }

  get(char: string): Glyph {
    const known = this.glyphs.get(char);
    if (known) return known;
    const cell = this.glyphs.size;
    // A full page: one that has been drawn before stands for the rest.
    if (cell === CELLS * CELLS) return this.glyphs.values().next().value as Glyph;
    const { context } = this;
    const x = (cell % CELLS) * CELL;
    const y = Math.floor(cell / CELLS) * CELL;
    context.font = `bold ${EM}px monospace`;
    context.fillStyle = "#ffffff";
    context.save();
    context.beginPath();
    context.rect(x, y, CELL, CELL);
    context.clip();
    context.fillText(char, x + GAP, y + BASELINE);
    context.restore();
    this.source.update();
    const glyph = { cell, advance: context.measureText(char).width / EM };
    this.glyphs.set(char, glyph);
    return glyph;
  }
}

/** Instances with one matrix, drawn by one call. */
class Batch {
  private readonly root = new Container();
  private readonly uniforms = new UniformGroup(viewUniforms(), { ubo: true });
  private readonly quads = new InstancedQuads(
    programs("debug", { vertex: VERTEX, fragment: FRAGMENT }, (code) =>
      code.debugWgsl(viewUniforms()),
    ),
    LAYOUT,
    { debugValues: this.uniforms, ...textureResources("uGlyphs", Texture.EMPTY.source) },
  );
  private data = new Float32Array(64 * STRIDE);
  private count = 0;

  constructor() {
    this.root.addChild(this.quads.mesh);
  }

  clear(): void {
    this.count = 0;
  }

  add(
    { color, alpha, width }: DebugShape,
    kind: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    x2 = 0,
    y2 = 0,
    x3 = 0,
    y3 = 0,
  ): void {
    const at = this.count++ * STRIDE;
    if (at === this.data.length) {
      const data = new Float32Array(2 * at);
      data.set(this.data);
      this.data = data;
    }
    const { data } = this;
    data[at] = x0;
    data[at + 1] = y0;
    data[at + 2] = x1;
    data[at + 3] = y1;
    data[at + 4] = x2;
    data[at + 5] = y2;
    data[at + 6] = x3;
    data[at + 7] = y3;
    data[at + 8] = color;
    data[at + 9] = alpha;
    data[at + 10] = width;
    data[at + 11] = kind;
  }

  upload(glyphs: TextureSource | undefined): void {
    if (this.count === 0) return;
    if (glyphs) setTexture(this.quads.shader, "uGlyphs", glyphs);
    this.quads.set(this.data, this.count, "normal");
  }

  /** `matrix` goes to the logical pixels of `target`, or of the canvas without one. */
  draw(renderer: Renderer, { a, b, c, d, tx, ty }: Readonly<Mat2d>, target?: Texture): void {
    if (this.count === 0) return;
    this.uniforms.uniforms.uView.set(a, b, c, d, tx, ty);
    renderer.render({ container: this.root, clear: false, ...(target && { target }) });
  }

  destroy(): void {
    this.root.destroy();
    this.quads.destroy();
  }
}

const PIXELS: Readonly<Mat2d> = mat2d.identity();

/** The shapes of `DebugDraw`: those in the world once per view, those on the screen once. */
export class DebugPicture {
  private readonly world = new Batch();
  private readonly screen = new Batch();
  private page: GlyphPage | undefined;
  /** Where the shape being added goes. */
  private batch = this.world;

  constructor(private readonly platform: Pick<Platform, "createCanvas">) {}

  update(shapes: readonly DebugShape[]): void {
    this.world.clear();
    this.screen.clear();
    for (const shape of shapes) {
      this.batch = shape.screen ? this.screen : this.world;
      if (shape.kind === "text") this.addText(shape);
      else if (shape.kind === "circle") {
        const [x, y] = shape.points as [number, number];
        this.batch.add(shape, shape.fill ? Kind.Disc : Kind.Circle, x, y, 0, 0, shape.radius);
      } else if (shape.fill) this.addFill(shape);
      else this.addLines(shape);
    }
    this.world.upload(this.page?.source);
    this.screen.upload(this.page?.source);
  }

  drawView(
    renderer: Renderer,
    { matrix, viewport }: View2D,
    target: Texture,
    alignedViewport: { readonly x: number; readonly y: number } = viewport,
  ): void {
    const [tx, ty] = [matrix.tx - alignedViewport.x, matrix.ty - alignedViewport.y];
    this.world.draw(renderer, { ...matrix, tx, ty }, target);
  }

  drawScreen(renderer: Renderer): void {
    this.screen.draw(renderer, PIXELS, renderer.view.texture);
  }

  destroy(): void {
    this.world.destroy();
    this.screen.destroy();
    this.page?.source.destroy();
  }

  private addLines(shape: DebugShape): void {
    const p = shape.points;
    const last = p.length - 2;
    for (let i = 0; i < last; i += 2) {
      this.batch.add(
        shape,
        Kind.Line,
        p[i] as number,
        p[i + 1] as number,
        p[i + 2] as number,
        p[i + 3] as number,
      );
    }
    if (!shape.closed || last < 4) return;
    const [x, y] = p as [number, number];
    this.batch.add(shape, Kind.Line, p[last] as number, p[last + 1] as number, x, y);
  }

  private addFill(shape: DebugShape): void {
    const p = shape.points;
    if (isRectangle(p)) {
      const [x0, y0, x1, y1, x2, y2, x3, y3] = p as [
        number,
        number,
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      this.batch.add(shape, Kind.Quad, x0, y0, x1, y1, x2, y2, x3, y3);
      return;
    }
    const corners = earcut(p as number[]);
    for (let i = 0; i < corners.length; i += 3) {
      const [a, b, c] = [corners[i], corners[i + 1], corners[i + 2]] as [number, number, number];
      const [x2, y2] = [p[2 * c] as number, p[2 * c + 1] as number];
      this.batch.add(
        shape,
        Kind.Quad,
        p[2 * a] as number,
        p[2 * a + 1] as number,
        p[2 * b] as number,
        p[2 * b + 1] as number,
        x2,
        y2,
        x2,
        y2,
      );
    }
  }

  private addText(shape: DebugShape): void {
    this.page ??= new GlyphPage(this.platform);
    const [x, y] = shape.points as [number, number];
    const { size } = shape;
    const cell = (CELL / EM) * size;
    const start = -(GAP / EM) * size;
    let left = start;
    let top = 0;
    for (const char of shape.text) {
      if (char === "\n") {
        left = start;
        top += LINE_HEIGHT * size;
        continue;
      }
      const glyph = this.page.get(char);
      this.batch.add(shape, Kind.Glyph, x, y, left, top, cell, glyph.cell);
      left += glyph.advance * size;
    }
  }
}

/** Upright rectangles, as `DebugDraw.rect` makes them, need no triangulation. */
const isRectangle = (p: readonly number[]): boolean =>
  p.length === 8 && p[1] === p[3] && p[2] === p[4] && p[5] === p[7] && p[6] === p[0];
