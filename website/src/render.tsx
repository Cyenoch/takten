import { renderToString } from "react-dom/server";
import { games } from "./games";
import { Site } from "./site";

for (const zh of [false, true]) {
  const lang = zh ? "zh-CN" : "en";
  const title = zh
    ? "Takten · 开源 TypeScript 游戏引擎"
    : "Takten · Open-source TypeScript game engine";
  const description = zh
    ? "Takten 是开源的 2D 与 3D 游戏引擎。试玩 Frostline 和 Emberfall，体验可视化编辑、动画混合与确定性回放。"
    : "Explore the visual editor, animation blending and deterministic replays in Takten, an open-source 2D and 3D engine. Play Frostline and Emberfall.";
  const html = renderToString(<Site zh={zh} />);
  await Bun.write(
    zh ? "website/dist/zh/index.html" : "website/dist/index.html",
    `<!doctype html>
<html lang="${lang}"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><meta name="description" content="${description}">
<meta property="og:title" content="${title}"><meta property="og:image" content="https://takten.dev/${games[0].id}.webp">
<link rel="alternate" hreflang="en" href="https://takten.dev/">
<link rel="alternate" hreflang="zh-CN" href="https://takten.dev/zh/">
<link rel="icon" href="/icon.png"><link rel="stylesheet" href="/site.css">
<script type="module" src="/client.js"></script></head><body><div id="root">${html}</div></body></html>`,
  );
}
