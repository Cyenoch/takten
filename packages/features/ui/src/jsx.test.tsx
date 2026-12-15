import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { Viewport } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";

import {
  Box,
  Column,
  Index,
  Scroll,
  signal,
  Text,
  typewriter,
  UiApi,
  uiPlugin,
  VirtualList,
  type ScrollNode,
  type UiChild,
  type UiNode,
  type UiOptions,
  type UiTextNode,
} from "./index";
import { jsx } from "./jsx-runtime";
import { jsxDEV } from "./jsx-dev-runtime";

const STEP = 1 / 60;

function setup(
  view: (ctx: {
    readonly app: ReturnType<typeof buildTestApp>;
    readonly platform: ReturnType<typeof headlessForTests>;
  }) => UiChild,
  options: {
    readonly viewport?: Partial<Viewport>;
    readonly ui?: Omit<UiOptions, "platform">;
  } = {},
) {
  const platform = headlessForTests({
    viewport: { width: 800, height: 600, ...options.viewport },
  });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform, ...options.ui })),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(STEP * 1000);
      app.frame(STEP + 1e-9);
    }
  };
  ui.mount(() => view({ app, platform }));
  frames();
  const pointer = (
    type: "down" | "move" | "up" | "cancel",
    x: number,
    y: number,
    id = 1,
    pointerType: "mouse" | "touch" | "pen" = "mouse",
    buttons = type === "down" ? 1 : 0,
  ) =>
    platform.input.emit({
      type: `pointer${type}`,
      id,
      pointerType,
      x,
      y,
      buttons,
    });
  const key = (code: string, keyName?: string) => {
    platform.input.emit({
      type: "keydown",
      code,
      ...(keyName !== undefined && { key: keyName }),
    });
    platform.input.emit({
      type: "keyup",
      code,
      ...(keyName !== undefined && { key: keyName }),
    });
  };
  return { app, platform, ui, frames, pointer, key };
}

describe("JSX/TSX runtime and component standardization", () => {
  test("jsxDEV attaches innermost debugSource on produced UiNodes while production jsx omits it", () => {
    let prodNode!: UiNode;
    let devNode!: UiNode;
    let leafNode!: UiNode;
    const OuterWrapper = () =>
      jsxDEV(
        Box,
        {
          ref: (n: UiNode) => {
            leafNode = n;
          },
        },
        undefined,
        false,
        { fileName: "Leaf.tsx", lineNumber: 10, columnNumber: 5 },
      );

    setup(() => [
      jsx(Box, {
        width: 20,
        height: 20,
        ref: (n: UiNode) => {
          prodNode = n;
        },
      }),
      jsxDEV(
        Box,
        {
          width: 20,
          height: 20,
          ref: (n: UiNode) => {
            devNode = n;
          },
        },
        undefined,
        false,
        { fileName: "hud.tsx", lineNumber: 42, columnNumber: 9 },
      ),
      jsxDEV(OuterWrapper, {}, undefined, false, {
        fileName: "Hud.tsx",
        lineNumber: 30,
        columnNumber: 9,
      }),
    ]);

    expect(prodNode.debugSource).toBeUndefined();
    expect(devNode.debugSource).toEqual({ file: "hud.tsx", line: 42, column: 9 });
    expect(leafNode.debugSource).toEqual({ file: "Leaf.tsx", line: 10, column: 5 });
  });
});

describe("Index<T> and O(1) createSelector ItemGrid", () => {
  test("Index reuses row nodes by index, updates item signals in place, and disposes trailing scopes", () => {
    const items = signal(["a", "b", "c"]);
    const builtAtIndex: number[] = [];
    const seenByRow: UiNode[] = [];

    const { frames } = setup(() => (
      <Column>
        <Index each={items} fallback={<Text>Empty</Text>}>
          {(item, index) => {
            builtAtIndex.push(index);
            return (
              <Box
                ref={(n) => {
                  seenByRow[index] = n;
                }}
              >
                <Text>{item}</Text>
              </Box>
            );
          }}
        </Index>
      </Column>
    ));

    expect(builtAtIndex).toEqual([0, 1, 2]);
    const row0 = seenByRow[0]!;
    const row1 = seenByRow[1]!;
    const row2 = seenByRow[2]!;

    // Updating element 1 in place reuses the same row node and updates its text signal.
    items.set(["a", "B2", "c"]);
    frames();
    expect(builtAtIndex).toEqual([0, 1, 2]);
    expect(row1.children[0]!.text?.value).toBe("B2");
    expect(row0.disposed).toBe(false);
    expect(row1.disposed).toBe(false);

    // Shrinking disposes trailing slot 2 cleanly without touching slots 0 and 1.
    items.set(["a", "B2"]);
    frames();
    expect(row0.disposed).toBe(false);
    expect(row1.disposed).toBe(false);
    expect(row2.disposed).toBe(true);

    // Emptying disposes remaining rows and shows fallback.
    items.set([]);
    frames();
    expect(row0.disposed).toBe(true);
    expect(row1.disposed).toBe(true);
  });
});

describe("Scroll.edgeFade and horizontal/dynamic VirtualList", () => {
  test("edgeFade tapers smoothly to 0 at scroll bounds and respects axis configuration", () => {
    let scroller!: ScrollNode;
    const { frames } = setup(() => (
      <Scroll
        ref={(n) => {
          scroller = n;
        }}
        width={200}
        height={100}
        edgeFade={24}
      >
        <Box width={200} height={300} />
      </Scroll>
    ));

    const view = scroller.children[0]!;
    // At top rest boundary (scrollY = 0), top fade must be 0 while bottom fade is 24.
    expect(view.clipFade).toEqual({ top: 0, right: 0, bottom: 24, left: 0 });

    // Scrolling 10px from top tapers top fade to 10 while bottom stays 24.
    scroller.scroll.scrollTo({ y: 10 }, false);
    frames();
    expect(view.clipFade).toEqual({ top: 10, right: 0, bottom: 24, left: 0 });

    // Scrolling to maxY (200) tapers bottom fade to 0 while top fade is 24.
    scroller.scroll.scrollTo({ y: 200 }, false);
    frames();
    expect(view.clipFade).toEqual({ top: 24, right: 0, bottom: 0, left: 0 });

    // Negative fade values clamp cleanly to 0; non-finite values throw.
    let clamped!: ScrollNode;
    setup(() => (
      <Scroll
        ref={(n) => {
          clamped = n;
        }}
        width={100}
        height={100}
        edgeFade={{ top: -10, bottom: 12 }}
      >
        <Box width={100} height={200} />
      </Scroll>
    ));
    expect(clamped.children[0]!.clipFade).toEqual({ top: 0, right: 0, bottom: 12, left: 0 });
    expect(() =>
      setup(() => (
        <Scroll width={100} height={100} edgeFade={Number.NaN}>
          <Box />
        </Scroll>
      )),
    ).toThrow(/edgeFade/);
  });

  test("VirtualList supports horizontal scroll with lanes and dynamic measured item sizes", () => {
    const items = Array.from({ length: 100 }, (_, i) => ({
      id: i,
      size: i % 2 === 0 ? 40 : 80,
    }));
    let horiz!: ScrollNode;
    let dyn!: ScrollNode;

    const { frames } = setup(() => (
      <Column gap="sm">
        <VirtualList
          ref={(n) => {
            horiz = n;
          }}
          scroll="horizontal"
          width={200}
          height={120}
          each={items}
          itemSize={50}
          lanes={2}
          itemGap={10}
        >
          {(item) => <Text>{() => `#${item().id}`}</Text>}
        </VirtualList>
        <VirtualList
          ref={(n) => {
            dyn = n;
          }}
          width={200}
          height={120}
          each={items}
          estimateItemSize={40}
          itemGap={5}
          by={(it) => it.id}
        >
          {(item) => <Box height={() => item().size} />}
        </VirtualList>
      </Column>
    ));

    // Horizontal VirtualList exposes maxX > 0 and maxY = 0, and virtualizes offscreen items.
    expect(horiz.scroll.maxX()).toBeGreaterThan(0);
    expect(horiz.scroll.maxY()).toBe(0);
    const horizContent = horiz.children[0]!.children[0]!.children[0]!;
    expect(horizContent.children.length).toBeLessThan(30);

    // Dynamic VirtualList settles measured heights (alternating 40 and 80) into prefix-sum offsets.
    frames(2);
    const dynContent = dyn.children[0]!.children[0]!.children[0]!;
    const firstChild = dynContent.children[0]!;
    const secondChild = dynContent.children[1]!;
    const thirdChild = dynContent.children[2]!;
    expect(firstChild.box.height).toBe(40);
    expect(secondChild.box.y).toBe(45);
    expect(secondChild.box.height).toBe(80);
    expect(thirdChild.box.y).toBe(130);
  });
});

describe("Rich text integration, widgets, and ui.suspendPointer", () => {
  test("Text resolves [key=action] reactively when ui.inputDevice changes and typewriter runs per-glyph revealEffect", () => {
    let richNode!: UiTextNode;
    let typedNode!: UiTextNode;
    let playback!: ReturnType<typeof typewriter>;

    const { ui, frames, key } = setup(
      () => (
        <Column gap="sm">
          <Text
            ref={(n) => {
              richNode = n;
            }}
            markup
          >
            {"Press [key=jump fallback=Space] [icon=check] [gradient=#ff0000,#0000ff]Hi[/gradient]"}
          </Text>
          <Text
            ref={(n) => {
              typedNode = n;
            }}
            revealEffect="pop"
            revealDuration={0.12}
          >
            Hello
          </Text>
        </Column>
      ),
      {
        ui: {
          resolveKey: (action, device) =>
            action === "jump"
              ? device === "gamepad"
                ? { icon: "pad_a", label: "A" }
                : "Space"
              : undefined,
        },
      },
    );

    expect(richNode.text.options.markup).toBe(true);
    const kbLayout = ui.text.layout(
      richNode.text.value,
      richNode.inherited!.text,
      Number.POSITIVE_INFINITY,
      richNode.text.options,
    );
    expect(kbLayout.glyphs.some((g) => g.run.keyHint?.label === "Space")).toBe(true);
    expect(kbLayout.glyphs.some((g) => g.run.icon?.name === "check")).toBe(true);
    expect(kbLayout.glyphs.some((g) => g.run.gradient !== undefined)).toBe(true);

    // Switching device to gamepad re-invalidates and updates [key=jump].
    ui.inputDevice.set("gamepad");
    frames();
    const padLayout = ui.text.layout(
      richNode.text.value,
      richNode.inherited!.text,
      Number.POSITIVE_INFINITY,
      richNode.text.options,
    );
    expect(padLayout.glyphs.some((g) => g.run.keyHint?.icon === "pad_a")).toBe(true);

    // Keyboard input switches inputDevice back to keyboard.
    key("Space", " ");
    frames();
    expect(ui.inputDevice.peek()).toBe("keyboard");

    // Per-glyph typewriter reveal records reveal timestamps and snaps on finish().
    playback = typewriter(typedNode, { speed: 20, revealEffect: "drop", revealDuration: 0.2 });
    frames(4);
    expect(typedNode.text.revealEffect).toBe("drop");
    expect(typedNode.text.revealDuration).toBe(0.2);
    expect(typedNode.text.visibleCharacters).toBeGreaterThan(0);
    expect(typedNode.text.revealStarts?.size).toBeGreaterThan(0);

    playback.finish();
    expect(typedNode.text.visibleCharacters).toBe(-1);
    expect(typedNode.text.revealStarts?.size).toBe(0);
  });

  test("ui.suspendPointer cancels active hover/press/capture, ignores input while active, and is nestable & idempotent", () => {
    let target!: UiNode;
    let hovers = 0;
    let unHovers = 0;
    let presses = 0;
    let pressEnds = 0;
    let cancels = 0;

    const { ui, pointer } = setup(() => (
      <Box
        ref={(n) => {
          target = n;
        }}
        width={120}
        height={60}
        onPress={() => presses++}
        onPressEnd={() => pressEnds++}
        onHoverChange={(h) => (h ? hovers++ : unHovers++)}
        onPointerCancel={() => cancels++}
      />
    ));

    const r = ui.rectOf(target);
    const x = r.x + 30;
    const y = r.y + 20;

    // Start hover + press on target.
    pointer("move", x, y);
    expect(target.hovered).toBe(true);
    expect(hovers).toBe(1);
    pointer("down", x, y);
    expect(target.pressed).toBe(true);
    expect(ui.hitTest(x, y)).toBe(target);

    // First suspend cancels active press & hover immediately.
    const releaseA = ui.suspendPointer();
    const releaseB = ui.suspendPointer();
    expect(ui.pointerSuspended).toBe(true);
    expect(target.hovered).toBe(false);
    expect(target.pressed).toBe(false);
    expect(unHovers).toBe(1);
    expect(pressEnds).toBe(1);
    expect(cancels).toBe(1);
    expect(presses).toBe(0);

    // Hit-testing & pointer events are ignored while suspended (no stale capture leak).
    expect(ui.hitTest(x, y)).toBeUndefined();
    expect(
      ui.pointer.handle({ type: "pointerdown", id: 2, pointerType: "mouse", x, y, buttons: 1 }),
    ).toBe(false);
    expect(
      ui.pointer.handle({ type: "pointerup", id: 1, pointerType: "mouse", x, y, buttons: 0 }),
    ).toBe(false);
    expect(presses).toBe(0);

    // Idempotent release of A leaves B active, so pointer stays suspended.
    releaseA();
    releaseA();
    expect(ui.pointerSuspended).toBe(true);
    expect(ui.hitTest(x, y)).toBeUndefined();

    // Releasing B resumes pointer processing cleanly.
    releaseB();
    expect(ui.pointerSuspended).toBe(false);
    expect(ui.hitTest(x, y)).toBe(target);

    // Fresh click works normally after resume.
    pointer("down", x, y);
    pointer("up", x, y);
    expect(presses).toBe(1);
  });
});
