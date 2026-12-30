import { join } from "node:path";
import {
  createAtlasClient,
  packAtlases,
  planAtlasGroups,
  writeAtlasPages,
  type PackAtlasesResult,
} from "../../../atlas/src/pluginEntry";

export async function atlasFixture(temp: string) {
  const input = {
    rootDir: join(temp, "project/assets"),
    cacheDir: join(temp, "packing"),
    defaults: { format: "png", trim: true, extrude: 2 } as const,
    config: {
      ball: ["ball.png"],
      magenta: ["magenta.png"],
      white: ["white.png"],
      yellow: ["yellow.png"],
    },
  };
  const common = { filter: "linear", residency: "room", colorSpace: "srgb" } as const;
  const usage = {
    residentBytes: 65536,
    entries: {
      ball: common,
      magenta: common,
      white: { ...common, filter: "nearest" },
      yellow: { ...common, residency: "hud" },
    },
    sequences: [["ball#0", "magenta#0", "ball#0", "magenta#0", "ball#0", "white#0", "yellow#0"]],
  } as const;
  const plan = await planAtlasGroups(input, usage);
  const original = await packAtlases(input);
  const reload = await packAtlases({ ...input, config: plan.config });
  if (
    JSON.stringify(reload.manifest) !== JSON.stringify(plan.packed.manifest) ||
    reload.pages.some((page, i) => page.hash !== plan.packed.pages[i]!.hash)
  )
    throw new Error("[pixels] reloaded atlas differs from planned revision");
  const publish = async (packed: PackAtlasesResult) => {
    await writeAtlasPages(join(temp, "files"), packed.pages);
    const atlas = createAtlasClient(packed.manifest);
    const files = Object.fromEntries(packed.pages.map((page) => [page.id, page.relPath]));
    const regions = Object.fromEntries(
      atlas.keys().map((key) => {
        const f = atlas.frames(key)[0]!;
        return [
          key + ".png",
          {
            page: f.page,
            x: f.x,
            y: f.y,
            width: f.width,
            height: f.height,
            origWidth: f.sourceWidth,
            origHeight: f.sourceHeight,
            trimX: f.trimX,
            trimY: f.trimY,
          },
        ];
      }),
    );
    return { files, regions };
  };
  return {
    before: { ...plan.before, published: await publish(original) },
    after: { ...plan.after, published: await publish(reload) },
    decisions: plan.decisions,
  };
}
