import { AssetsServiceKey } from "@takten/build";
import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";

/** Parse display-linear, unit-domain Cube files in red-fastest order. */
export function packCube(path: string, source: string) {
  let rgba: Uint8Array<ArrayBuffer> | undefined;
  let offset = 0;
  const lines = source.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const text = line.replace(/#.*/, "").trim();
    if (!text || /^TITLE\s+".*"$/.test(text)) continue;
    const at = path + ":" + (index + 1);
    const fields = text.split(/\s+/);
    const key = fields[0];
    if (key === "LUT_3D_SIZE") {
      const size = Number(fields[1]);
      if (rgba || fields.length !== 2 || !Number.isInteger(size) || size < 16 || size > 32)
        throw new Error(at + ": expected one LUT_3D_SIZE from 16 through 32");
      rgba = new Uint8Array(4 * size ** 3);
      continue;
    }
    if (key === "DOMAIN_MIN" || key === "DOMAIN_MAX") {
      const expected = key === "DOMAIN_MIN" ? 0 : 1;
      if (fields.length !== 4 || fields.slice(1).some((value) => Number(value) !== expected))
        throw new Error(at + ": expected unit-domain " + key);
      continue;
    }
    if (!rgba || offset === rgba.length || fields.length !== 3)
      throw new Error(at + ": expected LUT_3D_SIZE followed by one RGB triple per entry");
    for (const field of fields) {
      const value = Number(field);
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(field) || !(value >= 0 && value <= 1))
        throw new Error(at + ": invalid LUT value " + field + ", expected [0, 1]");
      rgba[offset++] = Math.round(255 * value);
    }
    rgba[offset++] = 255;
  }
  if (!rgba) throw new Error(path + ": missing LUT_3D_SIZE");
  if (offset !== rgba.length)
    throw new Error(path + ": expected " + rgba.length / 4 + " LUT entries, got " + offset / 4);
  return rgba;
}

export const name = "luts";
export default definePlugin({
  name,
  requires: [AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        yield* assets.importer(
          name,
          {
            kind: "lut3d",
            extensions: ["cube"],
            async convert({ path, content }) {
              return { name: path, content: new Blob([packCube(path, await content.text())]) };
            },
          },
          name,
        );
      }),
    ),
});
