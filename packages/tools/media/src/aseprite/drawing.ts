import { basename, extname } from "node:path";
import type { AsepriteFile } from "aseprite-io";
import sharp from "sharp";

import { hashOf, type DrawnClip } from "./clip";
import { drawFrame, readAseprite, topLayers, type LayerChoice } from "./file";
import { timelines } from "./timeline";

export interface SliceRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** For a `NineSlice`. */
  readonly borders?: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  };
  /** In pixels of the picture. */
  readonly pivot?: { readonly x: number; readonly y: number };
}

/** What a source becomes. Paths are relative to the assets folder. */
export interface Drawing {
  readonly folder: string;
  readonly pictures: ReadonlyMap<string, Uint8Array>;
  readonly clips: ReadonlyMap<string, DrawnClip>;
  /** Slice to picture to region. */
  readonly slices: Readonly<Record<string, Readonly<Record<string, SliceRegion>>>>;
}

function assertName(what: string, name: string): void {
  // eslint-disable-next-line no-control-regex
  if (/^[^.\s\\/:*?"<>|#\u0000-\u001f][^\\/:*?"<>|#\u0000-\u001f]*$/.test(name)) return;
  throw new Error(
    `the ${what} "${name}" becomes a file name; it cannot be empty, start with a dot or a space, or have one of \\ / : * ? " < > | #`,
  );
}

/** Many file systems ignore case. */
function assertDifferent(what: string, names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    assertName(what, name);
    if (seen.has(name.toLowerCase())) throw new Error(`two ${what}s are called "${name}"`);
    seen.add(name.toLowerCase());
  }
}

/** `run/0` for the first frame of the tag `run`, and the number in the file for a frame without a tag. */
function frameNames({ frames, tags }: AsepriteFile): string[] {
  return frames.map((_, i) => {
    const tag = tags.find(({ fromFrame, toFrame }) => fromFrame <= i && i <= toFrame);
    return tag ? `${tag.name}/${i - tag.fromFrame}` : `${i}`;
  });
}

function slicesOf(file: AsepriteFile, pictures: readonly (readonly string[])[]): Drawing["slices"] {
  assertDifferent(
    "slice",
    file.slices.map(({ name }) => name),
  );
  return Object.fromEntries(
    file.slices.map(({ name, keys }) => {
      const regions: [string, SliceRegion][] = pictures.flatMap((paths, frame) => {
        const key = keys.findLast((k) => k.frame <= frame);
        // That is how a slice ends.
        if (!key || key.width === 0 || key.height === 0) return [];
        const { x, y, width, height, ninePatch: center, pivot } = key;
        const region: SliceRegion = {
          x,
          y,
          width,
          height,
          ...(center && {
            borders: {
              left: center.centerX,
              top: center.centerY,
              right: width - center.centerX - center.centerWidth,
              bottom: height - center.centerY - center.centerHeight,
            },
          }),
          ...(pivot && { pivot: { x: x + pivot.x, y: y + pivot.y } }),
        };
        return paths.map((path): [string, SliceRegion] => [path, region]);
      });
      return [name, Object.fromEntries(regions)];
    }),
  );
}

/** Reads a source. With `separate`, every layer at the top of the list has pictures and a track of its own. */
export async function readDrawing(
  bytes: Uint8Array,
  folder: string,
  separate: boolean,
): Promise<Drawing> {
  const file = readAseprite(bytes);
  const names = frameNames(file);
  const layers: { choice: LayerChoice; folder: string; track: string }[] = separate
    ? topLayers(file).map(({ index, name }) => ({
        choice: index,
        folder: `${folder}/${name}`,
        track: `${name}:Sprite.texture`,
      }))
    : [{ choice: "all", folder, track: "Sprite.texture" }];
  if (separate) {
    assertDifferent(
      "layer",
      topLayers(file).map(({ name }) => name),
    );
  }
  const played = timelines(file, basename(folder, extname(folder)));
  assertDifferent(
    "tag",
    played.map(({ name }) => name),
  );

  layers.sort((a, b) => (a.track < b.track ? -1 : a.track > b.track ? 1 : 0));
  const pictures = new Map<string, Uint8Array>();
  const looks: string[] = [];
  const paths: string[][] = [];
  for (const [frame, name] of names.entries()) {
    const look: string[] = [];
    const own: string[] = [];
    for (const layer of layers) {
      const { data, width, height } = drawFrame(file, frame, layer.choice);
      const png = sharp(data, { raw: { width, height, channels: 4 } }).png({ compressionLevel: 9 });
      const path = `${layer.folder}/${name}.png`;
      pictures.set(path, new Uint8Array(await png.toBuffer()));
      look.push(hashOf(data));
      own.push(path);
    }
    // Compare the same named layers even when the artist changes their stacking order.
    looks.push(look.join("-"));
    paths.push(own);
  }
  const clips = played.map((timeline): [string, DrawnClip] => [
    `${folder}/${timeline.name}.clip.json`,
    {
      timeline,
      tracks: Object.fromEntries(
        layers.map(({ track }, i) => [
          track,
          timeline.shown.map(({ frame }) => paths[frame]?.[i] as string),
        ]),
      ),
      looks: timeline.shown.map(({ frame }) => looks[frame] as string),
    },
  ]);
  return { folder, pictures, clips: new Map(clips), slices: slicesOf(file, paths) };
}
