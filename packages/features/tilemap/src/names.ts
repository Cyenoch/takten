import type { DataReader } from "@takten/assets";
import type { NameList } from "@takten/scene/runtime";

import type { TileSetDef } from "./tilesetDef";

/** The project's lists of names, as scenes get them. Tile sets use `physics`, `light2d` and `navigation`. */
export type NameLists = Readonly<Record<string, NameList>>;

/** The masks in a tile set: which list of the project names their bits. */
export const MASKS = {
  collision: { list: "physics", fields: ["layer", "mask"] },
  occlusion: { list: "light2d", fields: ["mask"] },
  areas: { list: "navigation", fields: ["layers"] },
} as const;

/** A mask as documents write it: names separated by spaces, sorted. */
export const readMask = (r: DataReader): string => {
  const names = r.string().split(" ").filter(Boolean);
  for (const name of names) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) r.fail(`"${name}" is not a name`);
  }
  return sorted(names);
};

const sorted = (names: readonly string[]): string => [...new Set(names)].sort().join(" ");

/** The bits of a mask. */
export function maskBits(
  mask: string,
  list: string,
  lists: NameLists,
  fail: (message: string) => never,
): number {
  const indices = lists[list];
  if (!indices) return fail(`needs the names "${list}"; give them to tilemapPlugin({ names })`);
  let bits = 0;
  for (const name of mask.split(" ").filter(Boolean)) {
    const index = Array.isArray(indices)
      ? indices.indexOf(name)
      : Object.hasOwn(indices, name)
        ? (indices as Readonly<Record<string, number>>)[name]
        : undefined;
    if (index === undefined || index < 0) return fail(`there is no ${list} "${name}"`);
    if (index > 31) return fail(`${list} "${name}" is number ${index}; a mask has bits 0 to 31`);
    bits |= 1 << index;
  }
  return bits >>> 0;
}

/** A tile set with a name of one of the project's lists replaced; the same one if it does not use it. */
export function renameInTileSet(
  def: TileSetDef,
  list: string,
  from: string,
  to: string,
): TileSetDef {
  const out: Record<string, unknown> = { ...def };
  let found = false;
  for (const [part, masks] of Object.entries(MASKS)) {
    const record = def[part as keyof typeof MASKS];
    if (masks.list !== list || !record) continue;
    out[part] = Object.fromEntries(
      Object.entries(record).map(([key, layer]: [string, object]) => {
        const next = { ...layer } as Record<string, unknown>;
        for (const field of masks.fields) {
          const names = typeof next[field] === "string" ? next[field].split(" ") : [];
          if (!names.includes(from)) continue;
          found = true;
          next[field] = sorted(names.map((name) => (name === from ? to : name)));
        }
        return [key, next];
      }),
    );
  }
  return found ? (out as unknown as TileSetDef) : def;
}
