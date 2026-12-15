import type { TextApi, TextStyle } from "@takten/text";
import { Container, Mesh, MeshGeometry, type Texture } from "pixi.js";

import type { AtlasGlyph, GlyphAtlas } from "./glyphAtlas";

/** The characters a number font has unless told otherwise. */
export const NUMBER_CHARACTERS = "0123456789+-.,%×!";

export interface NumberPaint {
  /** Logical pixels the outline reaches out. */
  readonly outlineWidth?: number;
  /** 0xRRGGBB. */
  readonly outlineColor?: number;
}

/** A short text drawn from a number font. Its container is centred on the text. */
export interface NumberLabel {
  readonly container: Container;
  /** Logical pixels, at scale 1. */
  readonly width: number;
  /** 0xRRGGBB of the fill. Transparency is the container's `alpha`. */
  color: number;
  /** Throws for a character the font does not have. */
  set(text: string): void;
  destroy(): void;
}

export interface NumberFont {
  label(): NumberLabel;
  /** Gives its page back to the atlas. Labels of it must be destroyed before. */
  dispose(): void;
}

interface Char {
  readonly advance: number;
  readonly shift: number;
  readonly fill: AtlasGlyph;
  readonly outline: AtlasGlyph | undefined;
}

const quadIndices = (quads: number): Uint32Array => {
  const indices = new Uint32Array(quads * 6);
  for (let i = 0; i < quads; i++)
    indices.set(
      [0, 1, 2, 0, 2, 3].map((v) => v + 4 * i),
      i * 6,
    );
  return indices;
};

function quadMesh(texture: Texture): Mesh<MeshGeometry> {
  const geometry = new MeshGeometry({
    positions: new Float32Array(0),
    uvs: new Float32Array(0),
    indices: new Uint32Array(0),
  });
  // Batched with every other label of the font, whatever its colour: they all read one page.
  geometry.batchMode = "batch";
  return new Mesh({ geometry, texture });
}

/**
 * Draws `characters` once into a page of the atlas that is never cleared, at the size `style` has at `scale`.
 * Labels then write their quads straight from those glyphs: no layout, no atlas lookups, nothing uploaded.
 * Undefined while the page of a bitmap font loads.
 */
export function createNumberFont(
  atlas: GlyphAtlas,
  text: TextApi,
  style: TextStyle,
  paint: NumberPaint,
  characters: string,
  pixelsPerUnit: number,
): NumberFont | undefined {
  const { outlineWidth = 0, outlineColor = 0x000000 } = paint;
  const glyphs = [...characters].map((char) => {
    const layout = text.layout(char, style);
    const glyph = layout.glyphs[0];
    if (!glyph) throw new Error(`[render-pixi] number font: "${char}" lays out to nothing`);
    return { char, glyph, height: layout.height };
  });
  if (glyphs.length === 0)
    throw new Error("[render-pixi] a number font needs at least one character");
  const pixels = Math.max(1, Math.round(style.size * pixelsPerUnit * 4) / 4);
  const outline = Math.round(outlineWidth * pixelsPerUnit * 4) / 4;
  // Characters a bitmap font does not have come from another one.
  const faces = new Map(glyphs.map(({ char, glyph }) => [char, glyph.face]));
  const pinned = atlas.pin(faces, pixels, outline > 0 ? [0, outline] : [0]);
  if (!pinned) return undefined;
  const fills = pinned.get(0) as Map<string, AtlasGlyph>;
  const outlines = pinned.get(outline);
  const atlasPage = (fills.get(glyphs[0]?.char as string) as AtlasGlyph).page;
  const page = atlasPage.texture;
  const byChar = new Map<string, Char>(
    glyphs.map(({ char, glyph }) => [
      char,
      {
        advance: glyph.advance,
        shift: glyph.shift,
        fill: fills.get(char) as AtlasGlyph,
        outline: outline > 0 ? outlines?.get(char) : undefined,
      },
    ]),
  );
  const height = Math.max(...glyphs.map((g) => g.height));
  // From the middle of the line box to the baseline.
  const baseline = (glyphs[0]?.glyph.y ?? 0) - height / 2;

  return {
    dispose: () => atlas.unpin(atlasPage),
    label() {
      const container = new Container({ label: "number" });
      const outlineMesh = outline > 0 ? quadMesh(page) : undefined;
      const fillMesh = quadMesh(page);
      if (outlineMesh) {
        outlineMesh.tint = outlineColor;
        container.addChild(outlineMesh);
      }
      container.addChild(fillMesh);
      let width = 0;
      const write = (mesh: Mesh<MeshGeometry>, which: "fill" | "outline", run: readonly Char[]) => {
        const positions = new Float32Array(run.length * 8);
        const uvs = new Float32Array(run.length * 8);
        let x = -width / 2;
        run.forEach((c, i) => {
          const g = c[which] as AtlasGlyph;
          const left = x + c.shift + g.left * style.size;
          const top = baseline + g.top * style.size;
          const right = left + g.width * style.size;
          const bottom = top + g.height * style.size;
          positions.set([left, top, right, top, right, bottom, left, bottom], i * 8);
          uvs.set([g.u0, g.v0, g.u1, g.v0, g.u1, g.v1, g.u0, g.v1], i * 8);
          x += c.advance;
        });
        const { geometry } = mesh;
        geometry.positions = positions;
        geometry.uvs = uvs;
        if (geometry.indices.length !== run.length * 6) geometry.indices = quadIndices(run.length);
      };
      return {
        container,
        get width() {
          return width;
        },
        get color() {
          return fillMesh.tint;
        },
        set color(value: number) {
          fillMesh.tint = value;
        },
        set(value: string) {
          const run = [...value].map((char) => {
            const c = byChar.get(char);
            if (!c)
              throw new Error(
                `[render-pixi] the number font has no "${char}"; it has "${characters}"`,
              );
            return c;
          });
          width = run.reduce((sum, c) => sum + c.advance, 0);
          if (outlineMesh) write(outlineMesh, "outline", run);
          write(fillMesh, "fill", run);
        },
        destroy() {
          container.destroy({ children: true });
        },
      };
    },
  };
}
