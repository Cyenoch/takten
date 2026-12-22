import { join } from "node:path";
import { AsepriteFile, createPixels } from "aseprite-io";

const CLIP = "assets/hero.aseprite/run.clip.json";

/** One frame per shade of red, as the tag `run`. */
export function drawing(...shades: readonly number[]): Uint8Array {
  const file = new AsepriteFile(4, 4, "rgba");
  const layer = file.addLayer("body");
  for (const red of shades) {
    const pixels = Array.from({ length: 16 }, () => [red, 0, 0, 255]).flat();
    file.setCel(layer, file.addFrame(100), createPixels(pixels, 4, 4, "rgba"));
  }
  file.addTag("run", 0, shades.length - 1);
  return file.write();
}

/**
 * Brings a project that uses `@takten/media/aseprite` into this state: somebody shows the third frame of a drawing in a
 * track of their own, and then the artist removes that frame. `generate` runs the imports. Also for tests of other tools.
 */
export async function refuseImport(root: string, generate: () => Promise<unknown>) {
  const draw = (...shades: readonly number[]) =>
    Bun.write(join(root, "art/hero.aseprite"), drawing(...shades));
  const clip = () => Bun.file(join(root, CLIP)).json();
  const picture = (i: number) => `hero.aseprite/run/${i}.png`;
  const keys = ["tracks", "Ghost:Sprite.texture", "keys", "0"];
  // Clips can only be edited if the project says so.
  const authoring = join(root, "src/authoring.ts");
  await Bun.write(
    authoring,
    `import { animationKinds } from "@takten/animation/authoring";
${await Bun.file(authoring).text()}
export const dataKinds = animationKinds({ registry, events: [] });
`,
  );
  await draw(50, 100, 150);
  await generate();
  const doc = await clip();
  doc.tracks["Ghost:Sprite.texture"] = { keys: { 0: picture(2) } };
  await Bun.write(join(root, CLIP), JSON.stringify(doc));
  await draw(50, 100);
  return {
    file: CLIP,
    path: `/${keys.join("/")}`,
    clip,
    /** The command that makes the track show another picture; there are 0 and 1. */
    show: (i: number) => ({
      name: "data.set" as const,
      input: { file: CLIP, path: keys, value: picture(i) },
    }),
  };
}
