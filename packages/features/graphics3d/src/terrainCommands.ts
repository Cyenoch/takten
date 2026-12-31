import { DataReader } from "@takten/assets";
import {
  CommandError,
  defineCommand,
  readerKind,
  type DataKind,
  type DataRoot,
} from "@takten/commands";
import { Schema } from "effect";

import { readTerrain, terrainPlacements, terrainShape, type TerrainData } from "./terrain";
import { brushTerrain, MAX_TERRAIN_POINTS } from "./terrainBrush";

export function terrainOf(data: DataRoot, file = "the terrain") {
  return readTerrain(new DataReader(data, file));
}

const suffix = ".terrain.json";
const fraction = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const stroke = Schema.Struct({
  mode: Schema.Literals(["raise", "lower", "level", "smooth", "paint", "density"]),
  shape: Schema.optionalKey(Schema.Literals(["circle", "square"])),
  radius: Schema.Finite.check(Schema.isGreaterThan(0)),
  strength: fraction,
  points: Schema.Array(
    Schema.Struct({
      x: Schema.Finite,
      z: Schema.Finite,
      start: Schema.optionalKey(Schema.Literal(true)),
    }),
  ).check(Schema.isBetweenLength(1, MAX_TERRAIN_POINTS)),
  color: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffff }))),
  density: Schema.optionalKey(fraction),
  height: Schema.optionalKey(Schema.Finite),
  bounds: Schema.optionalKey(
    Schema.Struct({
      x: Schema.Natural,
      z: Schema.Natural,
      endX: Schema.Natural,
      endZ: Schema.Natural,
    }),
  ),
});

export type TerrainStroke = typeof stroke.Type;

const editTerrain = defineCommand(
  "terrain.stroke",
  "Sculpts or paints one stroke in terrain-local metres.",
  Schema.Struct({
    file: Schema.NonEmptyString.annotate({ description: "Project-relative .terrain.json file" }),
    stroke: stroke.annotate({
      description:
        "Points and the positive radius use local metres. Set start to true on a point to begin a disconnected line. A circle is the default. Strength sets the rise or drop in metres, or the blend fraction. Level uses the first point unless height is given. Paint uses 0xRRGGBB sRGB with white as the default. Density blends toward the density value (default 1). Set density to 0 to erase. Bounds are inclusive vertex indices",
    }),
  }).annotate({
    examples: [
      {
        file: "assets/terrain/ridge.terrain.json",
        stroke: {
          mode: "raise",
          radius: 2,
          strength: 0.5,
          points: [
            { x: -1, z: 0 },
            { x: 1, z: 0 },
          ],
        },
      },
    ],
  }),
  (draft, { file, stroke }) => {
    if (draft.kindOf(file)?.suffix !== suffix)
      throw new CommandError({
        code: "INVALID_INPUT",
        message: file + ": expected a terrain file",
      });
    const field = terrainOf(draft.dataFile(file), file);
    const { bounds } = stroke;
    if (
      bounds &&
      (bounds.x > bounds.endX ||
        bounds.z > bounds.endZ ||
        bounds.endX > field.columns ||
        bounds.endZ > field.rows)
    )
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `${file}: stroke.bounds must be ordered vertex indices within the terrain`,
      });
    const next = brushTerrain(field, stroke);
    if (next !== field) draft.replaceData(file, next);
  },
  { kinds: [suffix] },
);

export const terrainKind = readerKind({ suffix, read: readTerrain, commands: [editTerrain] });

/** Register instead of terrainKind when fixed steps read the terrain, including any extra surveys. */
export function simulationTerrainKind(sources: readonly string[] = []): DataKind {
  return {
    ...terrainKind,
    runtimeContent: (data) => terrainShape(data as TerrainData),
    simulationAssets: { sources, placements: terrainPlacements },
  };
}
