import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { editorStyles } from "../../packages/tools/editor/src/styles";
import { games } from "./games";

const out = "website/dist";
const styles = editorStyles({ src: import.meta.dir, reset: join(import.meta.dir, "base.css") });
await rm(out, { recursive: true, force: true });
await cp("website/covers", out, { recursive: true });
await cp("examples/cloudstep/assets/horizon.png", out + "/cloudstep.png");
await Bun.write(join(out, ".assetsignore"), "play/.*.publish.lock\n");
await cp("docs/images/editor.png", out + "/editor.png");
await cp("packages/tools/desktop/assets/takten.iconset/icon_128x128.png", out + "/icon.png");

for (const target of ["browser", "bun"] as const) {
  const client = target === "browser";
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, client ? "client.tsx" : "render.tsx")],
    target,
    outdir: client ? out : ".scratch/website",
    jsx: { runtime: "automatic", importSource: "react" },
    splitting: client,
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [styles.plugin],
  });
  if (!result.success) throw new AggregateError(result.logs, "Website build failed");
  if (client) await Bun.write(out + "/site.css", await styles.css());
  else await $`bun ${result.outputs[0]!.path}`;
}
await Promise.all(
  games.map(
    ({ id }) => $`bun run takten build examples/${id} --target web --out ${out}/play/${id}`,
  ),
);
