import { join } from "node:path";
import { EDITOR_FAVICON_HREF } from "@takten/tools-host/editorLoading";

import { editorStyles } from "../../styles";

/** Makes the states of the pointer and the focus show inside of `data-show="hover"` and so on. */
const held = (css: string) =>
  css
    .replace(/:(hover|active)(?![\w-])/g, ":is(:$1,[data-show~=$1] *)")
    .replace(/:focus(-visible|-within)?(?![\w-])/g, ":is(:focus$1,[data-show~=focus] *)");

export const OVERVIEW_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Components</title>
    <link rel="icon" href="${EDITOR_FAVICON_HREF}" />
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body><div id="editor"></div><script type="module" src="/code.js"></script></body>
</html>
`;

/** Every component of the editor in every state: `bun run overview`. Built again for each load of the page. */
if (import.meta.main) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(process.env["PORT"] ?? 0),
    development: process.env.NODE_ENV !== "production",
    routes: {
      "/": () => new Response(OVERVIEW_HTML, { headers: { "Content-Type": "text/html" } }),
      "/code.js": async () => {
        const build = await Bun.build({
          entrypoints: [join(import.meta.dir, "main.tsx")],
          target: "browser",
          define: {
            "process.env.NODE_ENV": JSON.stringify("development"),
          },
          sourcemap: "inline",
          plugins: [editorStyles().plugin],
        });
        return new Response(build.outputs[0]);
      },
      "/styles.css": async () => {
        const styles = editorStyles();
        await Bun.build({
          entrypoints: [join(import.meta.dir, "main.tsx")],
          target: "browser",
          plugins: [styles.plugin],
        });
        return new Response(held(await styles.css()), { headers: { "Content-Type": "text/css" } });
      },
    },
  });
  console.log(server.url.href);
}
