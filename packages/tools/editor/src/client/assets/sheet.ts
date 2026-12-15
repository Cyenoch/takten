import { parseTexturePath, regionPath } from "@takten/assets";

/** An image cut into equal frames, row by row. */
export interface Sheet {
  readonly image: string;
  readonly columns: number;
  readonly rows: number;
}

/** Null if the frames were not cut like that. */
export function sheetOf(textures: readonly string[]): Sheet | null {
  const parts = textures.map(parseTexturePath);
  const [first] = parts;
  if (!first) return null;
  const { url: image, region } = first;
  if (!region) return textures.length === 1 ? { image, columns: 1, rows: 1 } : null;
  const columns = new Set(parts.map((part) => part.region?.x)).size;
  const rows = new Set(parts.map((part) => part.region?.y)).size;
  const sheet = { image, columns, rows };
  const size = { width: region.width * columns, height: region.height * rows };
  const same = framesOf(sheet, size);
  return same.length === textures.length && same.every((path, i) => path === textures[i])
    ? sheet
    : null;
}

export function framesOf(
  { image, columns, rows }: Sheet,
  size: { readonly width: number; readonly height: number },
): readonly string[] {
  if (columns * rows === 1) return [image];
  const width = Math.max(1, Math.floor(size.width / columns));
  const height = Math.max(1, Math.floor(size.height / rows));
  return Array.from({ length: columns * rows }, (_, i) =>
    regionPath(image, (i % columns) * width, Math.floor(i / columns) * height, width, height),
  );
}
