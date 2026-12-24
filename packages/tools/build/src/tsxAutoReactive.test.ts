import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "@babel/parser";
import { createHostEffect, ENGINE_ROOT } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";
import { transformSync } from "esbuild";

import { bundleCode, gameEntry } from "./bundle";
import { buildDevPage } from "./devPage";
import { DOC_STUBS } from "./engineResolver";
import { bundleIncrementalUiModules } from "./hmrUi";
import { BuildServiceKey, buildTools } from "./index";
import { transformTsxAutoReactive } from "./tsxAutoReactiveTransform";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-tsx-auto-reactive-test-"));
});
afterAll(async () => {
  await rm(temp, { recursive: true, force: true });
});

async function makeProject(name: string, files: Record<string, string>) {
  const root = join(temp, name);
  await rm(root, { recursive: true, force: true });
  await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), root, { recursive: true });
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name }));
  await Bun.write(
    join(root, "tsconfig.json"),
    JSON.stringify({ extends: "./.takten/tsconfig.json" }),
  );
  for (const [path, text] of Object.entries(files)) {
    await Bun.write(join(root, path), text);
  }
  const hostScope = Scope.makeUnsafe();
  const opened = await Effect.runPromise(
    Effect.gen(function* () {
      const host = yield* createHostEffect();
      yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      const build = yield* host.service(BuildServiceKey);
      const project = yield* host.project.open(root);
      return { host, project, build };
    }).pipe(Scope.provide(hostScope)),
  );
  return {
    root,
    ...opened,
    close: () => Effect.runPromise(Scope.close(hostScope, Exit.void)),
  };
}

describe("transformTsxAutoReactive", () => {
  test("wraps reactive props, style properties, template/mixed children, and nested conditional JSX bottom-up", () => {
    const source = `import { Box, Text } from "@takten/ui";

export function Hud(props: { readonly value: number }, state: { readonly visible: boolean; readonly items: string[] }, hp: () => number, maxHp: () => number, open: () => boolean, w: () => number, i: number) {
  return (
    <Box
      width={hp() * 200}
      opacity={state.visible ? 1 : 0}
      label={props.value > 0 ? state.items[i] : "none"}
      style={{ width: hp() * 200, padding: 8 }}
      hoverStyle={{ opacity: !open() ? 0.5 : 1, borderWidth: 2 }}
    >
      <Text>{\`HP: \${hp()} / \${maxHp()}\`}</Text>
      <Text>HP: {hp()}</Text>
      <>{hp()}</>
      {open() && <Box width={w()} style={{ height: w() * 0.5, padding: 4 }}><Text>{hp()}</Text></Box>}
    </Box>
  );
}
`;
    const result = transformTsxAutoReactive(source, "src/hud.tsx");
    expect(result.changed).toBe(true);
    expect(result.code).toContain("width={() => (hp() * 200)}");
    expect(result.code).toContain("opacity={() => (state.visible ? 1 : 0)}");
    expect(result.code).toContain('label={() => (props.value > 0 ? state.items[i] : "none")}');
    expect(result.code).toContain("style={{ width: () => (hp() * 200), padding: 8 }}");
    expect(result.code).toContain(
      "hoverStyle={{ opacity: () => (!open() ? 0.5 : 1), borderWidth: 2 }}",
    );
    expect(result.code).toContain("<Text>{() => (`HP: ${hp()} / ${maxHp()}`)}</Text>");
    expect(result.code).toContain("<Text>HP: {() => (hp())}</Text>");
    expect(result.code).toContain("<>{() => (hp())}</>");
    expect(result.code).toContain(
      "{() => (open() && <Box width={() => (w())} style={{ height: () => (w() * 0.5), padding: 4 }}><Text>{() => (hp())}</Text></Box>)}",
    );
  });

  test("does not wrap static literals, event handlers, structural props, thunks, bare identifiers, or direct JSX elements", () => {
    const source = `import { Box, Button, Icon, Show, Text } from "@takten/ui";

const WIDTH = 200;
function handlePress() {}

export function StaticView(props: { readonly items: readonly string[] }, items: readonly string[]) {
  return (
    <Box
      key={props.items[0]}
      id="root"
      focusId={props.items[0]}
      slot="main"
      ref={(node) => void node}
      width={WIDTH}
      height={120}
      visible={true}
      opacity={1}
      style={{ width: 200, padding: 8 }}
      onClick={() => handlePress()}
      onPress={handlePress}
      onPointerDown={() => {}}
      onChange={(v) => void v}
      onFocus={() => {}}
      onBlur={() => {}}
      onKeyDown={() => {}}
    >
      <Button onPress={() => handlePress()} width={() => WIDTH}>
        <Icon name="check" />
        <Text>{"Static text"}</Text>
        <Text>{\`Static template\`}</Text>
      </Button>
      <Show when={items} fallback={<Text>Empty</Text>}>
        {(val) => <Text>{() => String(val().length)}</Text>}
      </Show>
    </Box>
  );
}
`;
    const result = transformTsxAutoReactive(source, "src/static.tsx");
    expect(result.changed).toBe(false);
    expect(result.code).toBe(source);
  });

  test("handles style arrays, spread style objects, TypeScript casts, and direct children attributes", () => {
    const source = `import { Box, Text } from "@takten/ui";

export function Styled(base: Record<string, unknown>, hp: () => number, extra: () => Record<string, unknown>) {
  return (
    <Box
      style={[base, { width: hp() * 100, padding: 6 }, extra()]}
      hoverStyle={{ ...extra(), opacity: hp() }}
      width={\`\${hp() * 100}%\` as const}
    >
      <Text children={hp()} />
    </Box>
  );
}
`;
    const result = transformTsxAutoReactive(source, "src/styled.tsx");
    expect(result.changed).toBe(true);
    expect(result.code).toContain(
      "style={[base, { width: () => (hp() * 100), padding: 6 }, () => (extra())]}",
    );
    expect(result.code).toContain("hoverStyle={() => ({ ...extra(), opacity: hp() })}");
    expect(result.code).toContain("width={() => (`${hp() * 100}%` as const)}");
    expect(result.code).toContain("<Text children={() => (hp())} />");
  });

  test("preserves exact newline counts and 1-based line numbers for every JSX element across multi-line TSX", () => {
    const source = `import { Box, Text } from "@takten/ui";

export function MultiLineHud(hp: () => number, maxHp: () => number, open: () => boolean) {
  return (
    <Box
      width={
        hp() *
        200
      }
      style={{
        height: maxHp() / 2,
        padding: 12,
      }}
    >
      <Text>
        {\`HP: \${hp()} / \${maxHp()}\`}
      </Text>
      {open() ? (
        <Box
          opacity={hp()}
        >
          <Text>Nested</Text>
        </Box>
      ) : null}
    </Box>
  );
}
`;
    const result = transformTsxAutoReactive(source, "src/multiline.tsx");
    expect(result.changed).toBe(true);

    const origLines = source.split("\n");
    const nextLines = result.code.split("\n");
    expect(nextLines.length).toBe(origLines.length);

    for (const marker of [
      "<Box",
      "<Text>",
      "<Box\n",
      "          opacity=",
      "          <Text>Nested</Text>",
    ]) {
      const lineBefore = origLines.findIndex((l) => l.includes(marker.split("\n")[0]!));
      const lineAfter = nextLines.findIndex((l) => l.includes(marker.split("\n")[0]!));
      expect(lineAfter).toBe(lineBefore);
    }
  });

  test("skips non-JSX files and React/non-Takten TSX files", () => {
    const reactSource = `import React from "react";
export function EditorPanel(props: { getWidth: () => number }) {
  return <div style={{ width: props.getWidth() }} onClick={() => {}}>{props.getWidth()}</div>;
}
`;
    const pragmaSource = `/** @jsxImportSource react */
export function ReactButton(props: { label: () => string }) {
  return <button>{props.label()}</button>;
}
`;
    const intrinsicOnlySource = `export function PlainDiv(props: { title: () => string }) {
  return <div>{props.title()}</div>;
}
`;
    const tsSource = `import { Box } from "@takten/ui"; export const x = Box({ width: 10 });`;

    expect(transformTsxAutoReactive(reactSource, "EditorPanel.tsx").changed).toBe(false);
    expect(transformTsxAutoReactive(pragmaSource, "ReactButton.tsx").changed).toBe(false);
    expect(
      transformTsxAutoReactive(intrinsicOnlySource, "PlainDiv.tsx", {
        assumeTaktenJsxRuntime: true,
      }).changed,
    ).toBe(false);
    expect(transformTsxAutoReactive(tsSource, "helper.ts").changed).toBe(false);

    const uiKitSource = `import { Button } from "@takten/ui-kit";
export function ActionBtn(disabled: () => boolean) {
  return <Button disabled={disabled()} />;
}
`;
    const uiKitRes = transformTsxAutoReactive(uiKitSource, "ActionBtn.tsx");
    expect(uiKitRes.changed).toBe(true);
    expect(uiKitRes.code).toContain("disabled={() => (disabled())}");
  });

  test("only wraps Reactive<T> props on known @takten/ui and @takten/ui-kit components and uses lazy __takten_get_* getters for custom and Bindable props", () => {
    const source = `import { Box, Box as UiBox, For, Image, Provide, Show, Switch, Text, VirtualList } from "@takten/ui";
import { Badge, Button, ListBox, Radio, Tree } from "@takten/ui-kit";

function CustomCard(props: { readonly hp: number; readonly title: string; readonly children?: unknown }) {
  return <UiBox width={props.hp * 200}><Text>{props.title.toUpperCase()}</Text>{props.children}</UiBox>;
}

export function Screen(
  props: { readonly renderRow: (item: () => string) => unknown; readonly renderBody: (v: () => boolean) => unknown },
  state: { readonly autoFocus: boolean; readonly enter: object; readonly dur: number; readonly sel: unknown; readonly exp: unknown; readonly item: { id: string } },
  hp: () => number,
  items: readonly string[],
  open: () => boolean,
  ctx: unknown,
  val: { readonly n: number },
  cases: Record<string, unknown>,
) {
  return (
    <Box autoFocus={state.autoFocus} enter={state.enter} width={hp() * 200}>
      <Text revealDuration={state.dur}>{hp()}</Text>
      <Image src={state.item.id} imageScale={val.n} />
      <Provide context={ctx} value={val.n}>{props.renderBody}</Provide>
      <Switch value={hp()} cases={cases} />
      <For each={items}>{props.renderRow}</For>
      <VirtualList each={items}>{props.renderRow}</VirtualList>
      <Show when={open()}>{props.renderBody}</Show>
      <CustomCard hp={hp()} title={state.item.id} label={(v: string) => v}>
        {props.renderRow}
      </CustomCard>
      <Button disabled={open()} width={hp() * 100} size="sm" />
      <Badge count={hp()} max={val.n} />
      <Radio value={state.item.id} />
      <ListBox items={items} selected={state.sel} by={(x: string) => x}>{props.renderRow}</ListBox>
      <Tree roots={items} expanded={state.exp} by={(x: string) => x} childrenOf={() => []}>{props.renderRow}</Tree>
    </Box>
  );
}
`;
    const res = transformTsxAutoReactive(source, "src/screen.tsx");
    expect(res.changed).toBe(true);
    // Known primitive reactive props wrapped, non-reactive primitive props untouched:
    expect(res.code).toContain(
      "<Box autoFocus={state.autoFocus} enter={state.enter} width={() => (hp() * 200)}>",
    );
    expect(res.code).toContain("<Text revealDuration={state.dur}>{() => (hp())}</Text>");
    expect(res.code).toContain("<Image src={() => (state.item.id)} imageScale={val.n} />");
    expect(res.code).toContain("<Provide context={ctx} value={val.n}>{props.renderBody}</Provide>");
    expect(res.code).toContain("<Switch value={() => (hp())} cases={cases} />");
    expect(res.code).toContain("<For each={items}>{props.renderRow}</For>");
    expect(res.code).toContain("<VirtualList each={items}>{props.renderRow}</VirtualList>");
    expect(res.code).toContain("<Show when={() => (open())}>{props.renderBody}</Show>");
    // Aliased primitive UiBox works; custom components use lazy getters; ui-kit Reactive<T> props thunk-wrap while Bindable/non-reactive use getters:
    expect(res.code).toContain(
      "<UiBox width={() => (props.hp * 200)}><Text>{() => (props.title.toUpperCase())}</Text>{() => (props.children)}</UiBox>",
    );
    expect(res.code).toContain(
      "<CustomCard __takten_get_hp={() => (hp())} __takten_get_title={() => (state.item.id)} label={(v: string) => v}>",
    );
    expect(res.code).toContain("{props.renderRow}");
    expect(res.code).toContain(
      '<Button disabled={() => (open())} width={() => (hp() * 100)} size="sm" />',
    );
    expect(res.code).toContain("<Badge count={() => (hp())} __takten_get_max={() => (val.n)} />");
    expect(res.code).toContain("<Radio __takten_get_value={() => (state.item.id)} />");
    expect(res.code).toContain(
      "<ListBox items={items} __takten_get_selected={() => (state.sel)} by={(x: string) => x}>{props.renderRow}</ListBox>",
    );
    expect(res.code).toContain(
      "<Tree roots={items} __takten_get_expanded={() => (state.exp)} by={(x: string) => x} childrenOf={() => []}>{props.renderRow}</Tree>",
    );
  });

  test("bails out on expressions containing unnested await or yield while still wrapping nested async callbacks", () => {
    const source = `import { Box, For, Text } from "@takten/ui";

export async function AsyncHud(hp: () => number, fetchBonus: () => Promise<number>, getState: () => Promise<{ hp: number }>, items: () => readonly string[]) {
  return (
    <Box width={hp() + (await fetchBonus())}>
      <Box width={(await getState()).hp} />
      <Text>{\`HP: \${hp()} + \${await fetchBonus()}\`}</Text>
      {hp() > 0 && <Box width={await fetchBonus()} />}
      <For each={items().map(async (x) => await Promise.resolve(x))}>{(item) => <Text>{item()}</Text>}</For>
    </Box>
  );
}

export function* GenHud(hp: () => number) {
  return (
    <Box width={(yield hp()) as number}>
      <Text>{yield hp()}</Text>
    </Box>
  );
}
`;
    const res = transformTsxAutoReactive(source, "src/async.tsx");
    expect(res.changed).toBe(true);
    // Must parse cleanly with zero SyntaxError!
    expect(() =>
      parse(res.code, { sourceType: "module", plugins: ["typescript", "jsx"] }),
    ).not.toThrow();

    expect(res.code).toContain("width={hp() + (await fetchBonus())}");
    expect(res.code).toContain("width={(await getState()).hp}");
    expect(res.code).toContain("<Text>{`HP: ${hp()} + ${await fetchBonus()}`}</Text>");
    expect(res.code).toContain("{hp() > 0 && <Box width={await fetchBonus()} />}");
    expect(res.code).toContain("width={(yield hp()) as number}");
    expect(res.code).toContain("<Text>{yield hp()}</Text>");
    // Nested `async` inside arrow callback still wraps cleanly:
    expect(res.code).toContain(
      "<For each={() => (items().map(async (x) => await Promise.resolve(x)))}>",
    );
  });
});

describe("End-to-end TSX auto-reactive build, typecheck, and runtime execution", () => {
  test("the project bundle uses numeric paths, fitted icons and planar entity getters", async () => {
    const ctx = await makeProject("literal-hud", {
      "src/icons.ts": `import { iconPath as fit } from "@takten/ui";
export const shape = fit("M2 3h36v8", { x: 0, y: 0, width: 48, height: 24 });`,
      "src/hud.tsx": `import { Vector, Follow, Offscreen, inspectVectorGeometry, uiPlugin, UiApi } from "@takten/ui";
import { createApp, buildApp } from "@takten/core";
import { assetsPlugin } from "@takten/assets";
import { textPlugin } from "@takten/text";
import { headlessRender, Render } from "@takten/render";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { shape } from "./icons";

export function run(platform) {
  return Effect.runSync(Effect.scoped(Effect.gen(function* () {
    const app = yield* buildApp(createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform })));
    const ui = app.get(UiApi);
    const props = { enemy: app.world.spawn() };
    addTransform(app.world, props.enemy, { x: 1200, y: 20 });
    app.get(Render).resize(800, 400, 1);
    let path, bar, mark;
    ui.mount(() => [
      <Vector ref={v => path = v} d="M1 2h38v30h-38z M8 8h8v8h-8z" fillRule="evenodd" width={40} height={40} color={1}/>,
      <Follow ref={v => bar = v} at={props.enemy} width={10} height={10}/>,
      <Offscreen ref={v => mark = v} at={props.enemy} inset={20}/>,
    ]);
    app.frame(1 / 60);
    app.frame(1 / 60);
    const geometry = inspectVectorGeometry(path);
    return [shape.strokes[0], geometry.containsPoint(4, 4), geometry.containsPoint(10, 10),
      ui.rectOf(bar).x + 5, app.get(Render).worldToScreen(1200, 20).x,
      ui.rectOf(mark).x + ui.rectOf(mark).width / 2];
  })));
}`,
    });
    try {
      const entry = join(ctx.root, "src/hud.tsx");
      const bundle = await bundleCode(
        ctx.project,
        "web",
        "export {run} from " + JSON.stringify(entry),
        { minify: false, splitting: false },
      );
      const code = await bundle.entry.text();
      expect(code).not.toContain("M1 2h38v30");
      expect(code).not.toContain("M2 3h36v8");
      const file = join(ctx.root, "hud.mjs");
      await Bun.write(file, code);
      const { headlessForTests } = await import("@takten/platform/testing");
      const { run } = await import(pathToFileURL(file).href);
      const [stroke, inside, hole, bar, expected, mark] = run(
        headlessForTests({ viewport: { width: 800, height: 400 } }),
      );
      expect(stroke).toEqual([1, 7.5, 19, 7.5, 19, 11.5]);
      expect(inside).toBe(true);
      expect(hole).toBe(false);
      expect(bar).toBeCloseTo(expected);
      expect(mark).toBeGreaterThan(700);
    } finally {
      await ctx.close();
    }
  });

  test("typechecks natural reactive TSX, bundles dev/web/wechat/HMR, updates signals reactively, and preserves jsxDEV debugSource lines", async () => {
    const hudSource = `import { Box, signal, Text, type UiNode, type UiTextNode } from "@takten/ui";

export const hp = signal(1);
export const maxHp = signal(100);
export const isVisible = signal(true);
export const showBadge = signal(true);

export interface HudRefs {
  root?: UiNode;
  hpText?: UiTextNode;
  mixedText?: UiTextNode;
  badge?: UiNode;
  manualBox?: UiNode;
}

export function Hud(props: { readonly refs: HudRefs }) {
  return (
    <Box
      ref={(n) => {
        props.refs.root = n;
      }}
      width={hp() * 200}
      opacity={isVisible() ? 1 : 0}
      style={{ height: maxHp() / 2, padding: 8 }}
    >
      <Text
        ref={(n) => {
          props.refs.hpText = n;
        }}
      >{\`HP: \${Math.round(hp() * maxHp())} / \${maxHp()}\`}</Text>
      <Text
        ref={(n) => {
          props.refs.mixedText = n;
        }}
      >HP: {Math.round(hp() * 100)}</Text>
      {showBadge() && (
        <Box
          ref={(n) => {
            props.refs.badge = n;
          }}
          width={hp() * 100}
        />
      )}
      <Box
        ref={(n) => {
          props.refs.manualBox = n;
        }}
        width={() => hp() * 80}
      />
    </Box>
  );
}
`;
    const hudLines = hudSource.split("\n");
    const expectedRootLine = hudLines.findIndex((l) => l.includes("<Box")) + 1;
    const expectedHpTextLine = hudLines.findIndex((l) => l.includes("<Text")) + 1;

    const ctx = await makeProject("tsx-auto-reactive-e2e", {
      "src/hud.tsx": hudSource,
      "src/runner.ts": `import { assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { UiApi, uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { Hud, hp, isVisible, maxHp, showBadge, type HudRefs } from "./hud";

export function runHudCheck(platform: Parameters<typeof uiPlugin>[0]["platform"]) {
  return Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const built = yield* buildApp(
          createApp({ maxEntities: 32 })
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(headlessRender())
            .use(textPlugin())
            .use(uiPlugin({ platform })),
        );
        const ui = built.get(UiApi);
        const refs: HudRefs = {};
        ui.mount(() => Hud({ refs }));
        built.frame(1 / 60);

        const initial = {
          width: refs.root!.box.width,
          height: refs.root!.box.height,
          paddingLeft: refs.root!.layout.padding.left,
          opacity: refs.root!.paint.opacity,
          hpText: refs.hpText!.text.value,
          mixedText: refs.mixedText!.text.value,
          badgeWidth: refs.badge?.box.width,
          manualWidth: refs.manualBox!.box.width,
          rootDebugLine: refs.root!.debugSource?.line,
          hpTextDebugLine: refs.hpText!.debugSource?.line,
        };

        hp.set(0.5);
        maxHp.set(200);
        isVisible.set(false);
        showBadge.set(false);
        built.frame(1 / 60);

        const updated = {
          width: refs.root!.box.width,
          height: refs.root!.box.height,
          paddingLeft: refs.root!.layout.padding.left,
          opacity: refs.root!.paint.opacity,
          hpText: refs.hpText!.text.value,
          mixedText: refs.mixedText!.text.value,
          badgeDisposed: refs.badge?.disposed,
          manualWidth: refs.manualBox!.box.width,
        };

        return { initial, updated };
      }),
    ),
  );
}
`,
      "src/main.ts": `import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { UiApi, mountHot, uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { Hud, type HudRefs } from "./hud";

const uiSetup: Plugin = {
  name: "ui-setup",
  requires: ["ui"],
  build(b) {
    b.startup((app) => {
      const ui = app.get(UiApi);
      const refs: HudRefs = {};
      mountHot(ui, "hud", Hud, { refs });
    });
  },
};

export const inputs = [];

export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp({ maxEntities: 64, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePluginForUnusedCheck())
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform }))
      .use(uiSetup);
  });

function spritePluginForUnusedCheck() {
  return { name: "noop", build() {} } satisfies Plugin;
}
`,
    });

    try {
      // 1. Verify TypeScript typechecks natural TSX & manual `() =>` TSX cleanly.
      await Effect.runPromise(ctx.build.ensureTypes(undefined));
      const tscProc = Bun.spawnSync(
        [
          join(dirname(ENGINE_ROOT), "node_modules/.bin/tsc"),
          "--noEmit",
          "-p",
          join(ctx.root, ".takten/tsconfig.game.json"),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect({
        exitCode: tscProc.exitCode,
        stdout: tscProc.stdout.toString(),
        stderr: tscProc.stderr.toString(),
      }).toEqual({ exitCode: 0, stdout: "", stderr: "" });

      // 2. Verify esbuild jsxDev compiles transformed TSX with exact 1:1 debugSource line numbers.
      const transformedHud = transformTsxAutoReactive(hudSource, join(ctx.root, "src/hud.tsx"));
      expect(transformedHud.changed).toBe(true);
      const devOrig = transformSync(hudSource, {
        loader: "tsx",
        sourcefile: "src/hud.tsx",
        jsx: "automatic",
        jsxDev: true,
        jsxImportSource: "@takten/ui",
      });
      const devTransformed = transformSync(transformedHud.code, {
        loader: "tsx",
        sourcefile: "src/hud.tsx",
        jsx: "automatic",
        jsxDev: true,
        jsxImportSource: "@takten/ui",
      });
      const lineNumbersOf = (jsCode: string) =>
        [...jsCode.matchAll(/lineNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
      const transformedLines = lineNumbersOf(devTransformed.code);
      expect(transformedLines).toEqual(lineNumbersOf(devOrig.code));
      expect(transformedLines).toContain(expectedRootLine);
      expect(transformedLines).toContain(expectedHpTextLine);

      // 3. Verify web-dev bundle runs with full reactivity.
      const runnerPath = join(ctx.root, "src/runner.ts");
      const devBundle = await bundleCode(
        ctx.project,
        "web-dev",
        `export { runHudCheck } from ${JSON.stringify(runnerPath)};`,
      );
      const devModulePath = join(ctx.root, "dev-runner.mjs");
      await Bun.write(devModulePath, await devBundle.entry.text());
      const { headlessForTests } = await import("@takten/platform/testing");
      const devMod = (await import(pathToFileURL(devModulePath).href)) as {
        runHudCheck(p: ReturnType<typeof headlessForTests>): {
          initial: Record<string, unknown>;
          updated: Record<string, unknown>;
        };
      };
      const devRes = devMod.runHudCheck(
        headlessForTests({ viewport: { width: 800, height: 600 } }),
      );
      expect(devRes.initial).toEqual({
        width: 200,
        height: 50,
        paddingLeft: 8,
        opacity: 1,
        hpText: "HP: 100 / 100",
        mixedText: "HP: 100",
        badgeWidth: 100,
        manualWidth: 80,
        rootDebugLine: undefined,
        hpTextDebugLine: undefined,
      });
      expect(devRes.updated).toEqual({
        width: 100,
        height: 100,
        paddingLeft: 8,
        opacity: 0,
        hpText: "HP: 100 / 200",
        mixedText: "HP: 50",
        badgeDisposed: true,
        manualWidth: 40,
      });

      // 3. Verify web production bundle preserves auto-reactivity (and strips debugSource).
      const prodBundle = await bundleCode(
        ctx.project,
        "web",
        `export { runHudCheck } from ${JSON.stringify(runnerPath)};`,
        { minify: false, splitting: false },
      );
      const prodModulePath = join(ctx.root, "prod-runner.mjs");
      await Bun.write(prodModulePath, await prodBundle.entry.text());
      const prodMod = (await import(pathToFileURL(prodModulePath).href)) as typeof devMod;
      const prodRes = prodMod.runHudCheck(
        headlessForTests({ viewport: { width: 800, height: 600 } }),
      );
      expect(prodRes.initial.width).toBe(200);
      expect(prodRes.initial.rootDebugLine).toBeUndefined();
      expect(prodRes.updated.width).toBe(100);
      expect(prodRes.updated.mixedText).toBe("HP: 50");
      expect(prodRes.updated.badgeDisposed).toBe(true);
      expect(prodRes.updated.manualWidth).toBe(40);

      // 4. Verify wechat mini-game bundle includes auto-reactive thunks.
      const prodModules = new Map([
        ...Object.entries(DOC_STUBS),
        ["__mini_game_start", `export const boot = { host: {}, start() {}, scope: undefined };`],
      ]);
      const wechatBundle = await bundleCode(
        ctx.project,
        "wechat",
        gameEntry(ctx.project, "wechat", { files: {}, regions: {} }),
        {
          minify: false,
          modules: prodModules,
          toolModules: new Set(["__mini_game_start"]),
        },
      );
      const wechatText = await wechatBundle.entry.text();
      expect(wechatText).toContain("hp() * 200");
      expect(wechatText).toContain("() =>");

      // 5. Verify dev UI HMR incremental bundling keeps auto-reactive transforms on edited .tsx files.
      const devPage = await Effect.runPromise(
        buildDevPage(ctx.host, "", undefined, { hotUi: true }),
      );
      expect(devPage.hmr).toBeDefined();
      const inc = await bundleIncrementalUiModules(
        ctx.project,
        [join(ctx.root, "src/hud.tsx")],
        devPage.hmr!,
        2,
      );
      expect(inc.needsFullReload).toBe(false);
      expect(inc.modules.length).toBe(1);
      const hmrText = await inc.modules[0]!.blob.text();
      expect(hmrText).toContain("() =>");
    } finally {
      await ctx.close();
    }
  });

  test("executes custom components (with ref), ui-kit reactive props, Icon/Image member Signals, Bindable signals, style array spreads, and Signal<callback> guards end-to-end", async () => {
    const viewSource = `import { Box, For, Icon, Image, Show, signal, Text, type Style, type UiNode, type UiTextNode } from "@takten/ui";
import { Badge, Button, ListBox, Radio, RadioGroup } from "@takten/ui-kit";

export const hp = signal(1);
export const title = signal("hero");
export const btnDisabled = signal(false);
export const count = signal(3);
export const iconName = signal<"check" | "close">("check");
export const imageSrc = signal(1);
export const extra = signal<readonly Style[]>([{ padding: 10 }, { height: 42 }]);
export const items = signal(["a", "b"]);
export const selected = signal<ReadonlySet<string | number>>(new Set(["a"]));
export const radioVal = signal("x");
export let signalCbInvocations = 0;
export const cbSignal = signal<(() => void) | undefined>(() => {
  signalCbInvocations++;
});

interface Refs {
  cardBox?: UiNode;
  cardWithRef?: UiNode;
  cardText?: UiTextNode;
  buttonNode?: UiNode;
  badgeNode?: UiNode;
  iconNode?: UiNode;
  imageNode?: UiNode;
  spreadStyleBox?: UiNode;
  forBox?: UiNode;
  showBox?: UiNode;
  customCallbackOut?: string;
}

function MyCard(props: {
  readonly hp: number;
  readonly title: string;
  readonly refs: Refs;
  readonly label: (v: string) => string;
}) {
  const doubled = props.hp * 2;
  const upper = props.title.toUpperCase();
  props.refs.customCallbackOut = props.label(upper);
  return (
    <Box
      ref={(n) => {
        props.refs.cardBox = n;
      }}
      width={props.hp * 200}
    >
      <Text
        ref={(n) => {
          props.refs.cardText = n;
        }}
      >{\`\${props.title.toUpperCase()}:\${doubled}\`}</Text>
    </Box>
  );
}

function RefCard(props: { readonly hp: number }) {
  return <Box width={props.hp * 200} />;
}

export function AppView(props: {
  readonly refs: Refs;
  readonly renderRow: (item: () => string) => ReturnType<typeof Text>;
}) {
  const state = { sel: selected, cbSig: cbSignal, icon: iconName, src: imageSrc };
  return (
    <Box>
      <MyCard
        hp={hp()}
        title={title()}
        refs={props.refs}
        label={(v) => \`[\${v}]\`}
      />
      <RefCard
        ref={(n) => {
          props.refs.cardWithRef = n;
        }}
        hp={hp()}
      />
      <Button
        ref={(n) => {
          props.refs.buttonNode = n;
        }}
        disabled={btnDisabled()}
        width={hp() * 100}
      >
        <Text>Go</Text>
      </Button>
      <Badge
        ref={(n) => {
          props.refs.badgeNode = n;
        }}
        count={count()}
      />
      <Icon
        ref={(n) => {
          props.refs.iconNode = n;
        }}
        name={state.icon}
      />
      <Image
        ref={(n) => {
          props.refs.imageNode = n;
        }}
        src={state.src}
      />
      <Box
        ref={(n) => {
          props.refs.spreadStyleBox = n;
        }}
        style={[...extra(), { width: hp() * 100 }]}
      />
      <Box
        ref={(n) => {
          props.refs.forBox = n;
        }}
      >
        <For each={items}>{props.renderRow}</For>
      </Box>
      <Box
        ref={(n) => {
          props.refs.showBox = n;
        }}
      >
        <Show when={state.cbSig}>
          <Text>HasCallback</Text>
        </Show>
      </Box>
      <ListBox items={items()} selected={state.sel} by={(x) => x}>
        {props.renderRow}
      </ListBox>
      <RadioGroup value={radioVal}>
        <Radio value={radioVal.peek()}>X</Radio>
      </RadioGroup>
    </Box>
  );
}
`;
    const ctx = await makeProject("tsx-auto-reactive-regressions", {
      "src/view.tsx": viewSource,
      "src/runner.ts": `import { assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { icons, Text, UiApi, uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { AppView, btnDisabled, cbSignal, count, extra, hp, iconName, imageSrc, items, selected, signalCbInvocations, title } from "./view";

export function runRegressionCheck(platform: Parameters<typeof uiPlugin>[0]["platform"]) {
  return Effect.runSync(
    Effect.scoped(
      Effect.gen(function* () {
        const built = yield* buildApp(
          createApp({ maxEntities: 32 })
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(headlessRender())
            .use(textPlugin())
            .use(uiPlugin({ platform })),
        );
        const ui = built.get(UiApi);
        const refs: Record<string, unknown> = {};
        ui.mount(() =>
          AppView({
            refs: refs as never,
            renderRow: (item) => Text(() => item()),
          }),
        );
        built.frame(1 / 60);

        const initial = {
          cardWidth: (refs.cardBox as { box: { width: number } }).box.width,
          refCardWidth: (refs.cardWithRef as { box: { width: number } }).box.width,
          cardText: (refs.cardText as { text: { value: string } }).text.value,
          customCallbackOut: refs.customCallbackOut,
          buttonDisabled: (refs.buttonNode as { disabled: boolean }).disabled,
          buttonWidth: (refs.buttonNode as { box: { width: number } }).box.width,
          badgeText: (refs.badgeNode as { children: { text?: { value: string } }[] }).children[0]
            ?.text?.value,
          iconIsCheck: (refs.iconNode as { icon: unknown }).icon === icons.check,
          imageTexture: (refs.imageNode as { image?: { texture: number } }).image?.texture,
          spreadWidth: (refs.spreadStyleBox as { box: { width: number } }).box.width,
          spreadHeight: (refs.spreadStyleBox as { box: { height: number } }).box.height,
          spreadPad: (refs.spreadStyleBox as { layout: { padding: { left: number } } }).layout
            .padding.left,
          forTexts: (refs.forBox as { children: { text?: { value: string } }[] }).children.map(
            (c) => c.text?.value,
          ),
          showCount: (refs.showBox as { children: unknown[] }).children.length,
          signalCbInvocations,
          selectedSize: selected().size,
        };

        hp.set(0.5);
        title.set("boss");
        btnDisabled.set(true);
        count.set(7);
        iconName.set("close");
        imageSrc.set(2);
        extra.set([{ padding: 14 }, { height: 64 }]);
        items.set(["a", "b", "c"]);
        cbSignal.set(undefined);
        built.frame(1 / 60);

        const updated = {
          cardWidth: (refs.cardBox as { box: { width: number } }).box.width,
          refCardWidth: (refs.cardWithRef as { box: { width: number } }).box.width,
          cardText: (refs.cardText as { text: { value: string } }).text.value,
          buttonDisabled: (refs.buttonNode as { disabled: boolean }).disabled,
          buttonWidth: (refs.buttonNode as { box: { width: number } }).box.width,
          badgeText: (refs.badgeNode as { children: { text?: { value: string } }[] }).children[0]
            ?.text?.value,
          iconIsClose: (refs.iconNode as { icon: unknown }).icon === icons.close,
          imageTexture: (refs.imageNode as { image?: { texture: number } }).image?.texture,
          spreadWidth: (refs.spreadStyleBox as { box: { width: number } }).box.width,
          spreadHeight: (refs.spreadStyleBox as { box: { height: number } }).box.height,
          spreadPad: (refs.spreadStyleBox as { layout: { padding: { left: number } } }).layout
            .padding.left,
          forTexts: (refs.forBox as { children: { text?: { value: string } }[] }).children.map(
            (c) => c.text?.value,
          ),
          showCount: (refs.showBox as { children: unknown[] }).children.length,
          signalCbInvocations,
        };

        return { initial, updated };
      }),
    ),
  );
}
`,
    });

    try {
      const runnerPath = join(ctx.root, "src/runner.ts");
      const bundle = await bundleCode(
        ctx.project,
        "web-dev",
        `export { runRegressionCheck } from ${JSON.stringify(runnerPath)};`,
      );
      const outPath = join(ctx.root, "regression-runner.mjs");
      await Bun.write(outPath, await bundle.entry.text());
      const { headlessForTests } = await import("@takten/platform/testing");
      const mod = (await import(pathToFileURL(outPath).href)) as {
        runRegressionCheck(p: ReturnType<typeof headlessForTests>): {
          initial: Record<string, unknown>;
          updated: Record<string, unknown>;
        };
      };
      const res = mod.runRegressionCheck(
        headlessForTests({ viewport: { width: 800, height: 600 } }),
      );
      expect(res.initial).toEqual({
        cardWidth: 200,
        refCardWidth: 200,
        cardText: "HERO:2",
        customCallbackOut: "[HERO]",
        buttonDisabled: false,
        buttonWidth: 100,
        badgeText: "3",
        iconIsCheck: true,
        imageTexture: 1,
        spreadWidth: 100,
        spreadHeight: 42,
        spreadPad: 10,
        forTexts: ["a", "b"],
        showCount: 1,
        signalCbInvocations: 0,
        selectedSize: 1,
      });
      expect(res.updated).toEqual({
        cardWidth: 100,
        refCardWidth: 100,
        cardText: "BOSS:2",
        buttonDisabled: true,
        buttonWidth: 50,
        badgeText: "7",
        iconIsClose: true,
        imageTexture: 2,
        spreadWidth: 50,
        spreadHeight: 64,
        spreadPad: 14,
        forTexts: ["a", "b", "c"],
        showCount: 0,
        signalCbInvocations: 0,
      });
    } finally {
      await ctx.close();
    }
  });

  test("transforms and passes the entire @takten/ui-kit jsx.test.tsx suite", async () => {
    const uiKitTestPath = join(ENGINE_ROOT, "features/ui-kit/src/jsx.test.tsx");
    const rawSource = await Bun.file(uiKitTestPath).text();
    const transformed = transformTsxAutoReactive(rawSource, uiKitTestPath);
    expect(transformed.changed).toBe(true);

    const outDir = join(temp, "transformed-uikit-test");
    await rm(outDir, { recursive: true, force: true });
    const virtualEntry = join(ENGINE_ROOT, "features/ui-kit/src/__auto_reactive_uikit.test.tsx");
    const buildResult = await Bun.build({
      entrypoints: [virtualEntry],
      files: { [virtualEntry]: `/** @jsxImportSource @takten/ui */\n${transformed.code}` },
      target: "bun",
      format: "esm",
      external: ["bun:test"],
      jsx: { runtime: "automatic", importSource: "@takten/ui", development: true },
      outdir: outDir,
      throw: false,
    });
    expect(buildResult.success, buildResult.logs.map((l) => l.message).join("\n")).toBe(true);
    const compiledFile = buildResult.outputs[0]!.path;
    const proc = Bun.spawnSync(["bun", "test", compiledFile], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const combined = `${proc.stdout.toString()}\n${proc.stderr.toString()}`;
    expect(proc.exitCode, combined).toBe(0);
    expect(combined).toContain("0 fail");
  });

  test("bun test requires @takten/build/tsx-preload for reactive TSX and succeeds via bunfig.toml or --preload while keeping line numbers, .ts files, and non-Takten JSX intact", async () => {
    const mainSource = `import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";

export const inputs = [];

export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp({ maxEntities: 32, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use({ name: "noop", build() {} } satisfies Plugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform }));
  });
`;
    const hudTestSource = [
      'import { expect, test } from "bun:test";',
      'import { createTestGame } from "@takten/build/testing";',
      'import { Box, Text, signal, UiApi, type UiNode, type UiTextNode } from "@takten/ui";',
      "",
      'test("TSX view updates reactively when signal changes and preserves stack line numbers", async () => {',
      "  const game = await createTestGame(import.meta.dir);",
      "  const ui = game.app.get(UiApi);",
      "  const count = signal(2);",
      "  let boxNode: UiNode | undefined;",
      "  let textNode: UiTextNode | undefined;",
      "  let renders = 0;",
      "",
      "  function CounterHud() {",
      "    renders++;",
      "    return (",
      "      <Box",
      "        ref={(n) => {",
      "          boxNode = n;",
      "        }}",
      "        style={{ width: count() * 10 }}",
      "      >",
      "        <Text",
      "          ref={(n) => {",
      "            textNode = n;",
      "          }}",
      "        >",
      "          {count()}",
      "        </Text>",
      "      </Box>",
      "    );",
      "  }",
      "",
      "  ui.mount(() => <CounterHud />);",
      "",
      "  game.frame(1);",
      "  const initialBox = boxNode;",
      "  expect((boxNode as unknown as { box: { width: number } }).box.width).toBe(20);",
      '  expect((textNode as unknown as { text: { value: string } }).text.value).toBe("2");',
      "  expect(renders).toBe(1);",
      "",
      "  count.set(7);",
      "  game.frame(1);",
      "  expect((boxNode as unknown as { box: { width: number } }).box.width).toBe(70);",
      '  expect((textNode as unknown as { text: { value: string } }).text.value).toBe("7");',
      "  expect(boxNode).toBe(initialBox);",
      "  expect(renders).toBe(1);",
      "",
      '  const stack = new Error("line-check").stack ?? "";',
      '  expect(stack).toContain("src/hud.test.tsx:48:");',
      "  game.close();",
      "});",
      "",
    ].join("\n");
    const plainTestSource = `import { expect, test } from "bun:test";
import { registerTsxPreload } from "@takten/build/tsx-preload";

test("plain .ts test files are unaffected and tsx-preload is idempotent", () => {
  const value: number = 21 * 2;
  expect(value).toBe(42);
  expect(registerTsxPreload()).toBe(false);
});
`;
    const customJsxRuntimeSource = `export function Fragment(props: { readonly children?: unknown }) {
  return props.children;
}
export function jsx(type: unknown, props: Record<string, unknown>) {
  return { type, props };
}
export const jsxs = jsx;
export const jsxDEV = jsx;
`;
    const customPragmaTestSource = `/** @jsxImportSource ./custom-jsx */
import { expect, test } from "bun:test";

function Widget(props: { readonly width: number }) {
  return props;
}

test("non-Takten @jsxImportSource TSX files are not wrapped", () => {
  const count = () => 5;
  const node = <Widget width={count() * 10} /> as unknown as { props: { width: number } };
  expect(node.props.width).toBe(50);
});
`;

    const ctx = await makeProject("bun-test-tsx-preload", {
      "scenes/main.scene": JSON.stringify({ entities: {} }),
      "src/main.ts": mainSource,
      "src/hud.test.tsx": hudTestSource,
      "src/plain.test.ts": plainTestSource,
      "src/custom-jsx/jsx-runtime.ts": customJsxRuntimeSource,
      "src/custom-jsx/jsx-dev-runtime.ts": customJsxRuntimeSource,
      "src/custom-pragma.test.tsx": customPragmaTestSource,
    });

    try {
      await Effect.runPromise(ctx.build.ensureTypes(undefined));

      // 1. Consuming project typechecks cleanly even when importing @takten/build/tsx-preload.
      const tscProc = Bun.spawnSync(
        [
          join(dirname(ENGINE_ROOT), "node_modules/.bin/tsc"),
          "--noEmit",
          "-p",
          join(ctx.root, "tsconfig.json"),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect({
        exitCode: tscProc.exitCode,
        stdout: tscProc.stdout.toString(),
        stderr: tscProc.stderr.toString(),
      }).toEqual({ exitCode: 0, stdout: "", stderr: "" });

      // 2. Without preload, reactive JSX evaluates statically once and fails reactivity assertions.
      const withoutPreload = Bun.spawnSync([process.execPath, "test", "src/hud.test.tsx"], {
        cwd: ctx.root,
        stdout: "pipe",
        stderr: "pipe",
      });
      const withoutOutput = `${withoutPreload.stdout.toString()}\n${withoutPreload.stderr.toString()}`;
      expect(withoutPreload.exitCode).not.toBe(0);
      expect(withoutOutput).toContain("Expected: 70");
      expect(withoutOutput).toContain("Received: 20");

      // 3. With bunfig.toml [test] preload = ["@takten/build/tsx-preload"], all tests pass.
      await Bun.write(
        join(ctx.root, "bunfig.toml"),
        '[test]\npreload = ["@takten/build/tsx-preload"]\n',
      );
      const withBunfig = Bun.spawnSync([process.execPath, "test"], {
        cwd: ctx.root,
        stdout: "pipe",
        stderr: "pipe",
      });
      const withBunfigOutput = `${withBunfig.stdout.toString()}\n${withBunfig.stderr.toString()}`;
      expect(withBunfig.exitCode, withBunfigOutput).toBe(0);
      expect(withBunfigOutput).toContain("3 pass");
      expect(withBunfigOutput).toContain("0 fail");

      // 4. With explicit --preload @takten/build/tsx-preload (without bunfig.toml), TSX test passes.
      await rm(join(ctx.root, "bunfig.toml"), { force: true });
      const withCliFlag = Bun.spawnSync(
        [process.execPath, "test", "--preload", "@takten/build/tsx-preload", "src/hud.test.tsx"],
        {
          cwd: ctx.root,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const withCliOutput = `${withCliFlag.stdout.toString()}\n${withCliFlag.stderr.toString()}`;
      expect(withCliFlag.exitCode, withCliOutput).toBe(0);
      expect(withCliOutput).toContain("0 fail");
    } finally {
      await ctx.close();
    }
  });
});
