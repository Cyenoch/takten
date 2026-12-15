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
  createInputGuard,
  createTheme,
  darkTheme,
  FocusScope,
  signal,
  Text,
  UiApi,
  uiPlugin,
  type Theme,
  type UiChild,
  type UiNode,
} from "@takten/ui";

import { Arrow } from "./arrow";
import { Button } from "./button";
import { Menu } from "./menu";
import { Popover, RichTooltip, Tooltip } from "./overlay";
import { Select } from "./select";
import {
  kitParts,
  partStyle,
  type ArrowState,
  type ButtonState,
  type MenuItemState,
  type ProgressBarState,
  type TabIndicatorState,
  type TabState,
  type TipCardState,
  type ToggleState,
} from "./skin";
import { ProgressBar } from "./slider";
import { Tabs } from "./tabs";
import { Toggle } from "./toggle";

const STEP = 1 / 60;

function setup(
  view: () => UiChild,
  theme?: Theme,
  viewport: Partial<Viewport> = {},
  scale?: number | ((v: Viewport) => number),
) {
  const platform = headlessForTests({ viewport: { width: 800, height: 600, ...viewport } });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform, ...(theme && { theme }), ...(scale !== undefined && { scale }) })),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(STEP * 1000);
      app.frame(STEP);
    }
  };
  ui.mount(view, { safeArea: false });
  frames(6);
  const key = (code: string) => {
    platform.input.emit({ type: "keydown", code });
    platform.input.emit({ type: "keyup", code });
    frames(3);
  };
  const pointer = (type: "down" | "move" | "up", x: number, y: number) =>
    platform.input.emit({
      type: `pointer${type}`,
      id: 1,
      pointerType: "mouse",
      x,
      y,
      buttons: type === "up" ? 0 : 1,
    });
  return { ui, frames, key, pointer };
}

function byRole(root: UiNode, role: string): UiNode[] {
  const out: UiNode[] = [];
  const walk = (n: UiNode) => {
    if (n.role === role) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(root);
  return out;
}

/** The cards of the open tip, in order. */
function cardsOf(root: UiNode): UiNode[] {
  const unit = byRole(root, "tooltip")[0]!;
  const content = unit.children[0]!;
  return content.children.length > 0 && content.children[0]!.children.length > 0
    ? content.children.filter((c) => c.layout.display !== "none")
    : [content];
}

/** A plum card with a thick ink outline, as a game would draw its own. */
const plum = (s: TipCardState) => ({
  background: 0x3a2140,
  borderWidth: 3,
  borderColor: 0x14101a,
  radius: 14,
  padding: 14,
  ...(s.card === "summary" && { background: 0x221427 }),
});

describe("skins", () => {
  test("a theme's card look is the only frame of every card of a tip", () => {
    const theme = createTheme(darkTheme, { parts: kitParts({ "tooltip.card": plum }) });
    const t = setup(
      () =>
        Box({ position: "absolute", left: 40, top: 40 }, [
          RichTooltip(
            { open: true, content: () => Text("Sword"), compare: () => Text("Axe") },
            Box({ width: 60, height: 30 }),
          ),
        ]),
      theme,
    );
    const cards = cardsOf(t.ui.root);
    expect(cards.length).toBe(2);
    for (const card of cards) {
      expect(card.resolved.background).toBe(0x3a2140);
      expect(card.resolved.borderWidth).toBe(3);
      expect(card.resolved.radius).toBe(14);
      // What it shows draws no frame of its own around the text.
      expect(card.children[0]!.resolved.borderWidth).toBeUndefined();
    }
  });

  test("an instance's look wins over the theme's, and the kit's look is used without either", () => {
    const theme = createTheme(darkTheme, { parts: kitParts({ "tooltip.card": plum }) });
    const t = setup(
      () => [
        Box({ position: "absolute", left: 40, top: 40 }, [
          RichTooltip(
            {
              open: true,
              content: "Own",
              skin: { card: { background: 0x123456, borderWidth: 0 } },
            },
            Box({ width: 60, height: 30 }),
          ),
        ]),
      ],
      theme,
    );
    const [card] = cardsOf(t.ui.root);
    expect(card!.resolved.background).toBe(0x123456);
    expect(card!.resolved.borderWidth).toBe(0);

    const plain = setup(() =>
      Box({ position: "absolute", left: 40, top: 40 }, [
        RichTooltip({ open: true, content: "Kit" }, Box({ width: 60, height: 30 })),
      ]),
    );
    expect(cardsOf(plain.ui.root)[0]!.resolved.background).toBe("surface");
  });

  test("a card's state says which card it is, whether it is narrowed, and whether focus opened it", () => {
    const seen: TipCardState[] = [];
    const long =
      "A card whose text wraps to the width of the area it is shown in, over a few lines.";
    const t = setup(
      () =>
        FocusScope({}, () =>
          // As tall as the screen: only beside it, where the cards have to get narrower.
          Box({ position: "absolute", left: 0, top: 10 }, [
            RichTooltip(
              {
                open: true,
                cardMaxWidth: 280,
                content: `${long} ${long}`,
                compare: `${long} ${long}`,
                skin: {
                  card: (s) => {
                    seen.push(s);
                    return {};
                  },
                },
              },
              Box({ width: 120, height: 580, autoFocus: true, onPress() {} }),
            ),
          ]),
        ),
      undefined,
      { width: 360, height: 640 },
    );
    t.key("ArrowDown");
    t.frames(20);
    const last = (card: TipCardState["card"]) => seen.findLast((s) => s.card === card);
    expect(last("main")?.focused).toBe(true);
    expect(seen.some((s) => s.narrowed)).toBe(true);
    expect(last("compare")?.focused).toBe(true);
  });

  test("a new theme restyles an open card", () => {
    const t = setup(() =>
      Box({ position: "absolute", left: 40, top: 40 }, [
        RichTooltip({ open: true, content: "Tip" }, Box({ width: 60, height: 30 })),
      ]),
    );
    t.ui.theme.set(createTheme(darkTheme, { parts: kitParts({ "tooltip.card": plum }) }));
    t.frames(2);
    expect(cardsOf(t.ui.root)[0]!.resolved.background).toBe(0x3a2140);
  });

  test("a popover's panel takes the theme's look with its side, and a menu its own part before that", () => {
    const sides: string[] = [];
    const theme = createTheme(darkTheme, {
      parts: kitParts({
        "popover.panel": (s) => {
          sides.push(s.side);
          return { background: 0x101010, borderWidth: 2 };
        },
        "menu.panel": { background: 0x202020, borderWidth: 4, padding: 6 },
      }),
    });
    let anchor!: UiNode;
    const t = setup(
      () =>
        Box({}, [
          (anchor = Box({ position: "absolute", left: 100, top: 100, width: 80, height: 30 })),
          Popover({ open: true, onClose() {}, anchor, trapFocus: false, role: "dialog" }, () =>
            Box({ width: 50, height: 20 }),
          ),
          Menu({
            open: true,
            onClose() {},
            anchor,
            placement: "top",
            items: [{ id: "a", label: "A" }],
          }),
        ]),
      theme,
    );
    const [panel] = byRole(t.ui.root, "dialog");
    expect(panel!.resolved.background).toBe(0x101010);
    expect(sides).toContain("bottom");
    const [menu] = byRole(t.ui.root, "menu");
    expect(menu!.resolved.background).toBe(0x202020);
    expect(menu!.resolved.borderWidth).toBe(4);
  });

  test("a menu with a thick frame that has to shrink keeps its list inside the frame", () => {
    const theme = createTheme(darkTheme, {
      parts: kitParts({ "menu.panel": { background: 0x202020, borderWidth: 4, padding: 10 } }),
    });
    const open = signal(false);
    let button!: UiNode;
    const t = setup(
      () =>
        FocusScope({}, () => {
          button = Box({
            position: "absolute",
            left: 100,
            top: 280,
            width: 120,
            height: 40,
            autoFocus: true,
            onPress: () => open.set(true),
          });
          Menu({
            open,
            onClose: () => open.set(false),
            anchor: button,
            items: Array.from({ length: 40 }, (_, i) => ({ id: String(i), label: `Item ${i}` })),
          });
          return button;
        }),
      theme,
    );
    t.key("Enter");
    t.frames(30);
    const [menu] = byRole(t.ui.root, "menu");
    const panel = t.ui.rectOf(menu!);
    const list = t.ui.rectOf(menu!.children[0]!);
    expect(panel.y + panel.height).toBeLessThanOrEqual(600 - 8 + 0.5);
    expect(list.y + list.height).toBeLessThanOrEqual(panel.y + panel.height - 4 - 10 + 0.5);
  });

  test("menu rows take the theme's item look from their state: focus, unavailable, submenu and its side", () => {
    const states = new Map<string, MenuItemState>();
    const theme = createTheme(darkTheme, {
      parts: kitParts({
        "menu.item": (s) => ({
          background: s.focused ? 0xaa0000 : s.unavailable ? 0x333333 : 0x111111,
          paddingX: 20,
        }),
      }),
    });
    const open = signal(false);
    let button!: UiNode;
    const t = setup(
      () =>
        FocusScope({}, () => {
          button = Box({
            position: "absolute",
            left: 100,
            top: 100,
            width: 120,
            height: 40,
            autoFocus: true,
            onPress: () => open.set(true),
          });
          Menu({
            open,
            onClose: () => open.set(false),
            anchor: button,
            items: [
              { id: "upgrade", label: "Upgrade" },
              { id: "sell", label: "Sell", unavailable: "Equipped" },
              { id: "more", label: "More", items: [{ id: "x", label: "X" }] },
            ],
            skin: {
              item: (s) => {
                states.set(s.hasSubmenu ? "more" : s.unavailable ? "sell" : "upgrade", s);
                return {};
              },
            },
          });
          return button;
        }),
      theme,
    );
    t.key("Enter");
    t.frames(5);
    // The menu's own look was used, and says what each row is.
    expect(states.get("upgrade")?.focused).toBe(true);
    expect(states.get("sell")?.unavailable).toBe(true);
    expect(states.get("more")?.hasSubmenu).toBe(true);
    expect(states.get("more")?.side).toBe("right");
    // A select, with no look of its own, takes the theme's.
    const value = signal(1);
    const sel = setup(
      () =>
        FocusScope({}, () =>
          Select({
            value,
            options: [
              { value: 1, label: "One" },
              { value: 2, label: "Two" },
            ],
            autoFocus: true,
          }),
        ),
      theme,
    );
    sel.key("Enter");
    sel.frames(5);
    const [first, second] = byRole(sel.ui.root, "option");
    expect(first!.resolved.background).toBe(0xaa0000);
    expect(first!.resolved.paddingX).toBe(20);
    expect(second!.resolved.background).toBe(0x111111);
  });

  test("a menu panel whose frame changes with its state keeps its list inside it on every frame", () => {
    const theme = createTheme(darkTheme, {
      parts: kitParts({
        "menu.panel": (s) => ({
          background: 0x202020,
          borderWidth: s.narrowed ? 8 : 1,
          padding: s.narrowed ? 20 : 0,
        }),
      }),
    });
    const open = signal(false);
    let button!: UiNode;
    const t = setup(
      () =>
        FocusScope({}, () => {
          button = Box({
            position: "absolute",
            left: 100,
            top: 280,
            width: 120,
            height: 40,
            autoFocus: true,
            onPress: () => open.set(true),
          });
          Menu({
            open,
            onClose: () => open.set(false),
            anchor: button,
            items: Array.from({ length: 40 }, (_, i) => ({ id: String(i), label: `Item ${i}` })),
          });
          return button;
        }),
      theme,
    );
    t.key("Enter");
    let checked = 0;
    for (let i = 0; i < 30; i++) {
      t.frames();
      const [menu] = byRole(t.ui.root, "menu");
      if (!menu || menu.resolved.borderWidth !== 8) continue;
      checked++;
      const panel = t.ui.rectOf(menu);
      const list = t.ui.rectOf(menu.children[0]!);
      expect(list.y).toBeGreaterThanOrEqual(panel.y + 8 + 20 - 0.5);
      expect(list.y + list.height).toBeLessThanOrEqual(panel.y + panel.height - 8 - 20 + 0.5);
    }
    expect(checked).toBeGreaterThan(20);
  });

  test("Button supports theme kitParts and instance skin while keeping focus, mash guard, disabled, and touch target sizing", () => {
    const seen: ButtonState[] = [];
    const theme = createTheme(darkTheme, {
      parts: kitParts({
        "button.root": (s) => ({
          background: s.disabled
            ? 0x222222
            : s.pressed
              ? 0x661111
              : s.focused
                ? 0x3366aa
                : 0x223344,
          radius: 4,
          paddingX: 16,
          fontSize: s.size,
        }),
      }),
    });
    const disabled = signal(false);
    let allowPress = false;
    let presses = 0;
    let themedBtn!: UiNode;
    let skinnedBtn!: UiNode;
    let defaultBtn!: UiNode;
    let guard!: ReturnType<typeof createInputGuard>;

    const t = setup(
      () =>
        FocusScope({}, () => {
          guard = createInputGuard(0.5);
          return [
            (themedBtn = Button(
              {
                variant: "primary",
                size: "sm",
                autoFocus: true,
                disabled,
                canPress: () => allowPress && guard.isOpen(),
                onPress: () => presses++,
              },
              "Themed",
            )),
            (skinnedBtn = Button(
              {
                size: "sm",
                skin: {
                  root: (s) => {
                    seen.push(s);
                    return {
                      background: s.pressed ? 0x990099 : s.hovered ? 0x550055 : 0x330033,
                      radius: 20,
                      paddingX: 24,
                    };
                  },
                },
                onPress: () => presses++,
              },
              "Skinned",
            )),
          ];
        }),
      theme,
      { width: 844, height: 390 },
      (v) => v.height / 720,
    );

    // Phone touch target minimum (>= 44 CSS px) stays enforced even with custom skin/parts and size "sm".
    const scale = t.ui.viewport.peek().scale;
    expect(Math.min(themedBtn.box.width, themedBtn.box.height) * scale).toBeGreaterThanOrEqual(
      44 - 1e-6,
    );
    expect(Math.min(skinnedBtn.box.width, skinnedBtn.box.height) * scale).toBeGreaterThanOrEqual(
      44 - 1e-6,
    );

    // Focus shows themed part look; instance skin wins over theme part.
    t.key("ArrowDown");
    t.key("ArrowUp");
    expect(t.ui.focus.focused).toBe(themedBtn);
    expect(themedBtn.resolved.background).toBe(0x3366aa);
    expect(themedBtn.resolved.radius).toBe(4);
    expect(skinnedBtn.resolved.background).toBe(0x330033);
    expect(skinnedBtn.resolved.radius).toBe(20);

    // Mash guard (`canPress` + `createInputGuard`) stays owned by ui-kit.
    const tr = t.ui.rectOf(themedBtn);
    t.pointer("down", (tr.x + tr.width / 2) * scale, (tr.y + tr.height / 2) * scale);
    t.pointer("up", (tr.x + tr.width / 2) * scale, (tr.y + tr.height / 2) * scale);
    expect(presses).toBe(0);
    allowPress = true;
    // Still within 0.5s input guard window: blocked.
    t.pointer("down", (tr.x + tr.width / 2) * scale, (tr.y + tr.height / 2) * scale);
    t.pointer("up", (tr.x + tr.width / 2) * scale, (tr.y + tr.height / 2) * scale);
    expect(presses).toBe(0);
    t.frames(30);
    expect(guard.isOpen()).toBe(true);
    t.pointer("down", (tr.x + tr.width / 2) * scale, (tr.y + tr.height / 2) * scale);
    t.pointer("up", (tr.x + tr.width / 2) * scale, (tr.y + tr.height / 2) * scale);
    expect(presses).toBe(1);

    // Hover + press update custom skin state.
    const sr = t.ui.rectOf(skinnedBtn);
    t.pointer("move", (sr.x + sr.width / 2) * scale, (sr.y + sr.height / 2) * scale);
    t.frames(2);
    expect(skinnedBtn.resolved.background).toBe(0x550055);
    t.pointer("down", (sr.x + sr.width / 2) * scale, (sr.y + sr.height / 2) * scale);
    t.frames(2);
    expect(skinnedBtn.resolved.background).toBe(0x990099);
    t.pointer("up", (sr.x + sr.width / 2) * scale, (sr.y + sr.height / 2) * scale);
    expect(presses).toBe(2);
    expect(seen.some((s) => s.hovered && s.pressed)).toBe(true);

    // Disabled state blocks activation and reflects in ButtonState.
    disabled.set(true);
    t.frames(2);
    expect(themedBtn.resolved.background).toBe(0x222222);
    t.pointer("down", (tr.x + tr.width / 2) * scale, (tr.y + tr.height / 2) * scale);
    t.pointer("up", (tr.x + tr.width / 2) * scale, (tr.y + tr.height / 2) * scale);
    expect(presses).toBe(2);

    // Default look stays intact when neither theme part nor skin is supplied.
    const plain = setup(() => (defaultBtn = Button({ variant: "primary" }, "Default")));
    expect(defaultBtn.resolved.background).toBe("accent");
    expect(defaultBtn.resolved.radius).toBe("md");
    expect(plain.ui.root).toBeDefined();
  });

  test("Toggle supports theme kitParts and instance skin across root, track, and thumb while owning state", () => {
    const seen: ToggleState[] = [];
    const theme = createTheme(darkTheme, {
      parts: kitParts({
        "toggle.track": (s) => ({
          background: s.checked ? 0x00aa44 : 0x444444,
          borderColor: 0x000000,
          borderWidth: 2,
        }),
        "toggle.thumb": (s) => ({
          background: s.checked ? 0xffffff : 0xbbbbbb,
          x: s.checked ? 18 : 0,
        }),
      }),
    });
    const on = signal(false);
    const disabled = signal(false);
    let themedToggle!: UiNode;
    let skinnedToggle!: UiNode;
    let defaultToggle!: UiNode;

    const t = setup(
      () => [
        (themedToggle = Toggle({ value: on, disabled }, "Music")),
        (skinnedToggle = Toggle(
          {
            value: on,
            disabled,
            skin: {
              root: (s) => ({ opacity: s.disabled ? 0.5 : 1 }),
              track: (s) => {
                seen.push(s);
                return {
                  width: 60,
                  height: 32,
                  radius: 8,
                  background: s.checked ? 0x1188ff : 0x222222,
                };
              },
              thumb: (s) => ({
                width: 22,
                height: 22,
                left: 4,
                top: 5,
                x: s.checked ? 30 : 0,
                background: 0xffeedd,
              }),
            },
          },
          "SFX",
        )),
      ],
      theme,
    );

    const themedTrack = themedToggle.children[0]!;
    const themedThumb = themedTrack.children[0]!;
    const skinnedTrack = skinnedToggle.children[0]!;
    const skinnedThumb = skinnedTrack.children[0]!;
    expect(themedTrack.resolved.background).toBe(0x444444);
    expect(skinnedTrack.resolved.background).toBe(0x222222);
    expect(skinnedTrack.box.width).toBe(60);
    expect(skinnedThumb.resolved.background).toBe(0xffeedd);
    expect(skinnedThumb.targets.x).toBe(0);

    // Pressing toggles value and updates both themed and instance-skinned parts.
    const r = t.ui.rectOf(themedToggle);
    t.pointer("down", r.x + r.width / 2, r.y + r.height / 2);
    t.pointer("up", r.x + r.width / 2, r.y + r.height / 2);
    t.frames(2);
    expect(on()).toBe(true);
    expect(themedToggle.valueText?.()).toBe("on");
    expect(themedTrack.resolved.background).toBe(0x00aa44);
    expect(themedThumb.targets.x).toBe(18);
    expect(skinnedTrack.resolved.background).toBe(0x1188ff);
    expect(skinnedThumb.targets.x).toBe(30);
    expect(seen.some((s) => s.checked)).toBe(true);

    // Disabled state prevents toggle and reaches skin state.
    disabled.set(true);
    t.frames(2);
    expect(skinnedToggle.resolved.opacity).toBe(0.5);
    t.pointer("down", r.x + r.width / 2, r.y + r.height / 2);
    t.pointer("up", r.x + r.width / 2, r.y + r.height / 2);
    expect(on()).toBe(true);

    // Clean defaults without parts or skin.
    const plain = setup(() => (defaultToggle = Toggle({ value: false }, "Plain")));
    expect(defaultToggle.children[0]!.resolved.background).toBe("sunken");
    expect(plain.ui.root).toBeDefined();
  });

  test("ProgressBar supports theme kitParts and instance skin across track, trail, and fill", () => {
    const seen: ProgressBarState[] = [];
    const theme = createTheme(darkTheme, {
      parts: kitParts({
        "progressbar.track": { background: 0x101018, height: 14, radius: 4 },
        "progressbar.trail": { background: 0x884444 },
        "progressbar.fill": (s) => ({
          background: s.value < 0.3 ? 0xff3333 : 0x33cc66,
          radius: 4,
        }),
      }),
    });
    const hp = signal(0.8);
    let themedBar!: UiNode;
    let skinnedBar!: UiNode;
    let defaultBar!: UiNode;

    const t = setup(
      () => [
        (themedBar = ProgressBar({ value: hp, trail: true, width: 200 })),
        (skinnedBar = ProgressBar({
          value: hp,
          tone: "warning",
          trail: true,
          width: 200,
          skin: {
            track: { background: 0x221122, height: 18, radius: 2 },
            trail: { background: 0xffaa00 },
            fill: (s) => {
              seen.push(s);
              return { background: 0xaa00ff, radius: 2 };
            },
          },
        })),
      ],
      theme,
    );

    expect(themedBar.resolved.background).toBe(0x101018);
    expect(themedBar.box.height).toBe(14);
    expect(themedBar.children[0]!.resolved.background).toBe(0x884444);
    expect(themedBar.children[1]!.resolved.background).toBe(0x33cc66);
    expect(themedBar.valueText?.()).toBe("80%");

    // Instance skin wins over theme parts and preserves reveal progress.
    expect(skinnedBar.resolved.background).toBe(0x221122);
    expect(skinnedBar.box.height).toBe(18);
    expect(skinnedBar.children[0]!.resolved.background).toBe(0xffaa00);
    expect(skinnedBar.children[1]!.resolved.background).toBe(0xaa00ff);
    expect(skinnedBar.children[1]!.paint.reveal).toBeCloseTo(0.8, 3);

    hp.set(0.2);
    t.frames(2);
    expect(themedBar.children[1]!.resolved.background).toBe(0xff3333);
    expect(themedBar.valueText?.()).toBe("20%");
    expect(seen.some((s) => s.tone === "warning" && s.trail && s.value === 0.2)).toBe(true);

    // Clean defaults without parts or skin.
    const plain = setup(() => (defaultBar = ProgressBar({ value: 0.5, width: 120 })));
    expect(defaultBar.resolved.background).toBe("sunken");
    expect(defaultBar.children[0]!.resolved.background).toBe("accent");
    expect(plain.ui.root).toBeDefined();
  });

  test("partStyle skips state() for static parts and ProgressBar value changes do not restyle static track/trail/fill", () => {
    let stateCalls = 0;
    let staticStyleFn!: () => unknown;
    let fnStyleFn!: () => unknown;
    const theme = createTheme(darkTheme, {
      parts: kitParts({
        "progressbar.track": { background: 0x141414, height: 12 },
        "progressbar.trail": { background: 0x552222 },
        "progressbar.fill": { background: 0x22aa44 },
      }),
    });
    const hp = signal(0.75);
    let defaultBar!: UiNode;
    let staticThemedBar!: UiNode;

    const t = setup(() => {
      staticStyleFn = partStyle(["progressbar.track"], undefined, { background: 0x000000 }, () => {
        stateCalls++;
        return { value: hp(), tone: "accent", trail: false };
      });
      fnStyleFn = partStyle(
        ["missing.part"],
        undefined,
        (s) => ({ background: s.value > 0 ? 0xffffff : 0x000000 }),
        () => {
          stateCalls++;
          return { value: hp(), tone: "accent", trail: false };
        },
      );
      return (staticThemedBar = ProgressBar({ value: hp, trail: true, width: 200 }));
    }, theme);
    const plain = setup(() => (defaultBar = ProgressBar({ value: hp, trail: true, width: 200 })));

    staticStyleFn();
    expect(stateCalls).toBe(0);
    fnStyleFn();
    expect(stateCalls).toBe(1);

    const trackStyleRef = staticThemedBar.sources.style;
    const trailStyleRef = staticThemedBar.children[0]!.sources.style;
    const fillStyleRef = staticThemedBar.children[1]!.sources.style;
    const defTrackStyleRef = defaultBar.sources.style;
    const defTrailStyleRef = defaultBar.children[0]!.sources.style;
    const defFillStyleRef = defaultBar.children[1]!.sources.style;

    hp.set(0.35);
    t.frames(2);
    plain.frames(2);
    expect(staticThemedBar.sources.style).toBe(trackStyleRef);
    expect(staticThemedBar.children[0]!.sources.style).toBe(trailStyleRef);
    expect(staticThemedBar.children[1]!.sources.style).toBe(fillStyleRef);
    expect(defaultBar.sources.style).toBe(defTrackStyleRef);
    expect(defaultBar.children[0]!.sources.style).toBe(defTrailStyleRef);
    expect(defaultBar.children[1]!.sources.style).toBe(defFillStyleRef);
    expect(t.ui.lastPlacements).toBe(0);
    expect(plain.ui.lastPlacements).toBe(0);
    expect(staticThemedBar.children[1]!.targets.reveal).toBeCloseTo(0.35, 3);
  });

  test("explicit ProgressBar fill prop overrides theme kitParts['progressbar.fill']", () => {
    const theme = createTheme(darkTheme, {
      parts: kitParts({
        "progressbar.fill": (s) => ({
          background: s.value < 0.3 ? 0xff3333 : 0x33cc66,
          radius: 4,
        }),
      }),
    });
    const hp = signal(0.8);
    const customFill = signal<number>(0x0088ff);
    let staticFillBar!: UiNode;
    let reactiveFillBar!: UiNode;

    const t = setup(
      () => [
        (staticFillBar = ProgressBar({ value: hp, fill: 0xffaa00, width: 200 })),
        (reactiveFillBar = ProgressBar({ value: hp, fill: customFill, width: 200 })),
      ],
      theme,
    );

    expect(staticFillBar.children[0]!.resolved.background).toBe(0xffaa00);
    expect(staticFillBar.children[0]!.resolved.radius).toBe(4);
    expect(reactiveFillBar.children[0]!.resolved.background).toBe(0x0088ff);

    hp.set(0.15);
    customFill.set(0x9933ff);
    t.frames(2);
    expect(staticFillBar.children[0]!.resolved.background).toBe(0xffaa00);
    expect(reactiveFillBar.children[0]!.resolved.background).toBe(0x9933ff);
  });

  test("Arrow and Popover/Tooltip support kitParts and skin.arrow customization", () => {
    const theme = createTheme(darkTheme, {
      parts: kitParts({
        "arrow.root": (s: ArrowState) => ({
          color: s.side === "top" ? 0xff4455 : 0x4488ff,
          borderWidth: 2,
        }),
        "popover.arrow": { color: 0x22cc88 },
        "tooltip.arrow": { color: 0xffaa00 },
      }),
    });

    const t = setup(() => {
      const anchor = Box({ width: 60, height: 30 });
      return [
        anchor,
        Popover(
          {
            anchor,
            open: () => true,
            onClose: () => {},
            placement: "bottom",
            arrow: { width: 12, height: 6 },
          },
          Text("Menu"),
        ),
        Tooltip(
          { content: "Hint", arrow: { width: 10, height: 6 } },
          Box({ focusId: "tip-anchor", width: 40, height: 20, onPress: () => {} }),
        ),
        Arrow({ side: "top", width: 14, height: 7 }),
      ];
    }, theme);

    t.ui.focus.set(t.ui.focus.byId("tip-anchor")!);
    t.frames(2);

    const drawings: UiNode[] = [];
    const walk = (n: UiNode) => {
      if (n.drawing) drawings.push(n);
      for (const c of n.children) walk(c);
    };
    walk(t.ui.root);
    expect(drawings.length).toBeGreaterThanOrEqual(3);
  });

  test("Tabs supports skin.tab, skin.indicator, kitParts, and renderTab", () => {
    const active = signal("gen");
    const seenRender: number[] = [];
    const theme = createTheme(darkTheme, {
      parts: kitParts({
        "tabs.tab": (s: TabState) => ({
          background: s.selected ? 0x114488 : 0x222222,
          radius: 8,
        }),
        "tabs.indicator": (s: TabIndicatorState) => ({
          background: s.index === 1 ? 0xff5500 : 0x00cc88,
        }),
      }),
    });

    let themedTabs!: UiNode;
    let instanceTabs!: UiNode;
    const t = setup(
      () => [
        (themedTabs = Tabs({
          tabs: [
            { id: "gen", label: "General", content: Text("Gen body") },
            { id: "aud", label: "Audio", content: Text("Aud body") },
          ],
          value: () => active(),
          onChange: (id) => active.set(id),
          renderTab: (item, state) => {
            seenRender.push(state.index);
            return Text(() => `${item.label as string}:${state.selected() ? "*" : ""}`);
          },
        })),
        (instanceTabs = Tabs({
          tabs: [{ id: "one", label: "One", content: Text("One") }],
          value: "one",
          skin: {
            tab: { paddingX: 24, radius: 12 },
            indicator: { height: 5, background: 0x112233 },
          },
        })),
      ],
      theme,
    );

    const bar = themedTabs.children[0]!;
    const tab0 = bar.children[0]!;
    const tab1 = bar.children[1]!;
    const indicator = bar.children[2]!;
    expect(seenRender).toEqual([0, 1]);
    expect(tab0.resolved.radius).toBe(8);
    expect(tab0.resolved.background).toBe(0x114488);
    expect(tab1.resolved.background).toBe(0x222222);
    expect(indicator.resolved.background).toBe(0x00cc88);

    const instBar = instanceTabs.children[0]!;
    expect(instBar.children[0]!.layout.padding.left).toBe(24);
    expect(instBar.children[0]!.resolved.radius).toBe(12);
    expect(instBar.children[1]!.resolved.height).toBe(5);
    expect(instBar.children[1]!.resolved.background).toBe(0x112233);

    active.set("aud");
    t.frames(2);
    expect(tab1.resolved.background).toBe(0x114488);
    expect(indicator.resolved.background).toBe(0xff5500);
  });
});
