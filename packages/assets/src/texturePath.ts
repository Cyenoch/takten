import { splitReference } from "./assetPath";

export interface TextureRegionTrim {
  readonly trimX: number;
  readonly trimY: number;
  readonly origWidth: number;
  readonly origHeight: number;
}

export interface TextureRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly trimX?: number;
  readonly trimY?: number;
  readonly origWidth?: number;
  readonly origHeight?: number;
}

export interface TexturePath {
  readonly url: string;
  /** Part of the image in pixels; absent for the whole image. */
  readonly region?: TextureRegion;
}

export type RegionPath<P extends string> =
  | `${P}#xywh=${number},${number},${number},${number}`
  | `${P}#xywh=${number},${number},${number},${number}&trim=${number},${number},${number},${number}`;

function assertRegionInt(value: unknown, label: string, min: number, prefix: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(
      `${prefix}: ${label} must be a finite integer >= ${min} (got ${String(value)})`,
    );
  }
  return value;
}

/** Validate finite integer invariants on a `TextureRegion` (and optional trim metadata). */
export function validateTextureRegion(region: TextureRegion, context?: string): void {
  const prefix = context
    ? `[assets] invalid texture region "${context}"`
    : "[assets] invalid texture region";
  if (typeof region !== "object" || region === null || Array.isArray(region)) {
    throw new Error(`${prefix}: region must be a non-null object`);
  }
  assertRegionInt(region.x, "x", 0, prefix);
  assertRegionInt(region.y, "y", 0, prefix);
  const width = assertRegionInt(region.width, "width", 1, prefix);
  const height = assertRegionInt(region.height, "height", 1, prefix);

  const { trimX, trimY, origWidth, origHeight } = region;
  const trimFields = [trimX, trimY, origWidth, origHeight];
  const definedCount = trimFields.filter((v) => v !== undefined).length;
  if (definedCount === 0) return;
  if (definedCount !== 4) {
    throw new Error(
      `${prefix}: incomplete trim metadata (trimX, trimY, origWidth, and origHeight must all be present)`,
    );
  }
  const tx = assertRegionInt(trimX, "trimX", 0, prefix);
  const ty = assertRegionInt(trimY, "trimY", 0, prefix);
  const ow = assertRegionInt(origWidth, "origWidth", 1, prefix);
  const oh = assertRegionInt(origHeight, "origHeight", 1, prefix);
  if (width + tx > ow) {
    throw new Error(`${prefix}: width + trimX (${width} + ${tx}) exceeds origWidth (${ow})`);
  }
  if (height + ty > oh) {
    throw new Error(`${prefix}: height + trimY (${height} + ${ty}) exceeds origHeight (${oh})`);
  }
}

/**
 * A texture is named by one string, so scene files can store it: `"hero.png"`, or one cell of a sheet as
 * `"hero.png#xywh=32,0,32,32"` (a W3C media fragment).
 */
export function regionPath<P extends string>(
  url: P,
  x: number,
  y: number,
  width: number,
  height: number,
): `${P}#xywh=${number},${number},${number},${number}`;
export function regionPath<P extends string>(
  url: P,
  x: number,
  y: number,
  width: number,
  height: number,
  trim: TextureRegionTrim | undefined,
): RegionPath<P>;
export function regionPath<P extends string>(
  url: P,
  x: number,
  y: number,
  width: number,
  height: number,
  trim?: TextureRegionTrim,
): RegionPath<P> {
  if (!trim) return `${url}#xywh=${x},${y},${width},${height}`;
  validateTextureRegion({ x, y, width, height, ...trim }, url);
  return `${url}#xywh=${x},${y},${width},${height}&trim=${trim.trimX},${trim.trimY},${trim.origWidth},${trim.origHeight}`;
}

export function parseTexturePath(path: string): TexturePath {
  const { file: url, fragment } = splitReference(path);
  if (url === "") throw new Error(`[assets] texture path "${path}" has no file`);
  if (fragment === undefined) return { url };
  const m = /^xywh=(\d+),(\d+),(\d+),(\d+)(?:&trim=(\d+),(\d+),(\d+),(\d+))?$/.exec(fragment);
  const [x, y, width, height] = m ? m.slice(1, 5).map(Number) : [];
  if (x === undefined || y === undefined || !width || !height) {
    throw new Error(
      `[assets] texture path "${path}": expected "#xywh=x,y,width,height" in whole pixels with a non-empty size`,
    );
  }
  if (m?.[5] === undefined) {
    return { url, region: { x, y, width, height } };
  }
  const [trimX, trimY, origWidth, origHeight] = m.slice(5, 9).map(Number) as [
    number,
    number,
    number,
    number,
  ];
  const region: TextureRegion = { x, y, width, height, trimX, trimY, origWidth, origHeight };
  validateTextureRegion(region, path);
  return { url, region };
}
