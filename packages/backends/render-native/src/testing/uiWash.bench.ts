// Run on a desktop with TAKTEN_NATIVE_LIB pointing to the built native host.
import assert from "node:assert/strict";
import { assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { nativePlatform } from "@takten/platform/native";
import { MeshWriter, Render } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import {
  Box,
  Drawing,
  Icon,
  Image,
  NineSlice,
  Row,
  signal,
  Text,
  UiApi,
  uiPlugin,
} from "@takten/ui";
import { Effect } from "effect";

import { NativeRender, nativeRender, nativeUi } from "../index";

const width = 320;
const height = 96;
const check = Effect.gen(function* () {
  const platform = yield* Platform;
  const app = yield* buildApp(
    createApp()
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(spritePlugin)
      .use(nativeRender())
      .use(textPlugin())
      .use<never, never, UiApi>(uiPlugin({ platform, scale: 1 }))
      .use(nativeUi()),
  );
  const render = app.get(Render);
  assert(render instanceof NativeRender && render.host);
  const host = render.host;
  const { pixelWidth, pixelHeight } = host.windowInfo();
  const read = () => {
    app.frame(1 / 60);
    assert.equal(render.lastFramePresents, 1, host.lastError());
    const data = new Uint8Array(pixelWidth * pixelHeight * 4);
    const size = new Uint32Array(2);
    assert.equal(host.bindings.readbackRgba(host.ptr, data, size), 0, host.lastError());
    assert.deepEqual([...size], [pixelWidth, pixelHeight]);
    return data;
  };
  // Blue on black gives an independent coverage mask, including translucent texels and text edges.
  const pixels = new Uint8Array(4 * 4 * 4);
  for (const i of [5, 6, 9, 10]) pixels.set([0, 0, 255, i % 2 ? 128 : 255], i * 4);
  const src = render.uploadStraightRgba(pixels, 4, 4, false);
  const mesh = new MeshWriter();
  mesh.triangle(
    mesh.vertex(4, 36, 0, 0, 0x0000ffff),
    mesh.vertex(20, 4, 0, 0, 0x0000ff80),
    mesh.vertex(36, 36, 0, 0, 0x0000ffff),
  );
  const ui = app.get(UiApi);
  const disabled = signal(false);
  const square = { width: 40, height: 40 };
  ui.mount(
    () =>
      Box(
        { width: "100%", height: "100%", background: 0 },
        Row(
          {
            width,
            height: 72,
            padding: 12,
            gap: 12,
            transition: "none",
            onPress() {},
            hoverStyle: { wash: "#ff000080" },
            disabled,
            disabledStyle: { wash: "#00ff00" },
          },
          [
            Image({ ...square, src }),
            NineSlice({ ...square, src, slice: 1 }),
            Icon({ ...square, name: "pack", color: 0x0000ff }),
            Drawing({ ...square, color: 0xffffff, draw: () => mesh.build() }),
            Text("饮品", { width: 80, fontSize: 25, color: 0x0000ff }),
          ],
        ),
      ),
    { safeArea: false },
  );
  const move = (y: number) =>
    ui.pointer.handle({ type: "pointermove", pointerType: "mouse", buttons: 0, id: 1, x: 30, y });
  const stop = render.collectStats();
  const normal = read();
  const draws = render.stats.draws;
  move(32);
  const hover = read();
  const hoverDraws = render.stats.draws;
  move(88);
  assert.deepEqual(read(), normal);
  disabled.set(true);
  const dimmed = read();
  const disabledDraws = render.stats.draws;
  stop();
  const ink = [0, 0, 0, 0, 0];
  for (let i = 0; i < normal.length; i += 4) {
    const coverage = normal[i + 2]!;
    if (coverage) {
      const x = (((i / 4) % pixelWidth) * width) / pixelWidth;
      const column = Math.min(4, Math.floor((x - 12) / 52));
      ink[column] = ink[column]! + 1;
    }
    // The GPU blends before rounding. Both the reference coverage and the final
    // channel have up to half a byte step of error on the interpolated triangle.
    const red = 128 / 255;
    const blue = 1 - red;
    assert(Math.abs(hover[i]! - coverage * red) <= (1 + red) / 2, "hover red coverage");
    assert.equal(hover[i + 1], 0);
    assert(Math.abs(hover[i + 2]! - coverage * blue) <= (1 + blue) / 2, "hover blue coverage");
    assert.equal(dimmed[i], 0);
    assert.equal(dimmed[i + 1], coverage, "disabled wash must preserve coverage");
    assert.equal(dimmed[i + 2], 0);
    assert.equal(hover[i + 3], normal[i + 3]);
    assert.equal(dimmed[i + 3], normal[i + 3]);
  }
  assert(
    ink.every((count) => count > 0),
    "each UI primitive must contribute visible pixels",
  );
  assert.equal(hoverDraws, draws);
  assert.equal(disabledDraws, draws);
});

await Effect.runPromise(
  Effect.scoped(check).pipe(
    Effect.provide(nativePlatform({ width, height, title: "UI wash", presentMode: "immediate" })),
  ),
);
