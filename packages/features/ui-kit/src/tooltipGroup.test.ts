import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import {
  Box,
  Column,
  createInteraction,
  FocusScope,
  Follow,
  Row,
  UiApi,
  uiPlugin,
  useUi,
  type UiChild,
  type UiNode,
} from "@takten/ui";

import { Tooltip } from "./overlay";
import { createTooltipGroup, TooltipGroupProvider, type TooltipGroup } from "./tooltipGroup";

const STEP = 1 / 60;

function setup(view: () => UiChild, touchPrimary?: boolean) {
  const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
  if (touchPrimary !== undefined) Object.assign(platform.input, { touchPrimary });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform })),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(STEP * 1000);
      app.frame(STEP);
    }
  };
  ui.mount(view, { safeArea: false });
  frames(2);
  const key = (code: string) => {
    platform.input.emit({ type: "keydown", code });
    platform.input.emit({ type: "keyup", code });
    frames();
  };
  const hover = (node: UiNode | undefined) => {
    const r = node ? ui.rectOf(node) : { x: 790, y: 590, width: 0, height: 0 };
    platform.input.emit({
      type: "pointermove",
      id: 1,
      pointerType: "mouse",
      x: r.x + r.width / 2,
      y: r.y + r.height / 2,
      buttons: 0,
    });
  };
  const tips = () => {
    const out: string[] = [];
    const walk = (n: UiNode) => {
      if (n.role === "tooltip") out.push(String(n.children[0]?.children[0]?.text?.value ?? ""));
      for (const c of n.children) walk(c);
    };
    walk(ui.root);
    return out;
  };
  const click = (node: UiNode) => {
    const r = ui.rectOf(node);
    const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
    platform.input.emit({ type: "pointerdown", id: 1, pointerType: "mouse", x, y, buttons: 1 });
    platform.input.emit({ type: "pointerup", id: 1, pointerType: "mouse", x, y, buttons: 0 });
  };
  const press = (x: number, y: number, pointerType: "mouse" | "pen") => {
    platform.input.emit({ type: "pointerdown", id: 2, pointerType, x, y, buttons: 1 });
    platform.input.emit({ type: "pointerup", id: 2, pointerType, x, y, buttons: 0 });
    frames();
  };
  return { platform, ui, frames, key, hover, tips, click, press };
}

/** Frames until a tip shows, at most `max`. */
function framesUntil(t: ReturnType<typeof setup>, max: number): number {
  for (let i = 1; i <= max; i++) {
    t.frames();
    if (t.tips().length > 0) return i;
  }
  return Infinity;
}

const items = (group: TooltipGroup | undefined, nodes: UiNode[]) =>
  Row(
    { gap: 40, padding: 100 },
    ["Sword", "Shield"].map((name, i) =>
      Tooltip(
        { content: name, delay: 0.5, ...(group && { group }) },
        (nodes[i] = Box({ width: 60, height: 40, onPress() {} })),
      ),
    ),
  );

test("a tooltip follows a moving screen anchor and hides as soon as its point is lost", () => {
  let point: { x: number; y: number } | undefined = { x: 200, y: 150 };
  const t = setup(() =>
    FocusScope({}, () =>
      Follow(
        { space: "screen", at: () => point },
        Tooltip({ content: "Kit", delay: 0 }, Box({ width: 90, height: 40, onPress() {} })),
      ),
    ),
  );
  t.frames(15);
  const tip = t.ui.overlays.parent.children.find((node) => node.role === "tooltip")!;
  const initial = t.ui.rectOf(tip);
  expect(tip.paint.opacity).toBe(1);
  point = { x: 400, y: 150 };
  t.frames();
  expect(t.ui.rectOf(tip).x - initial.x).toBe(200);
  point = undefined;
  t.frames();
  expect(tip.paint.opacity).toBe(0);
  expect(tip.hit).toBe("ignoreAll");
});

test.each(["mouse", "touch"] as const)(
  "a lost %s anchor hides its exiting tip even with motion paused",
  (pointerType) => {
    let visible = true;
    const t = setup(() =>
      Follow(
        { space: "screen", at: () => (visible ? { x: 200, y: 150 } : undefined) },
        Tooltip({ content: "Kit", delay: 0 }, Box({ width: 90, height: 40, onPress() {} })),
      ),
    );
    const touch = pointerType === "touch";
    t.platform.input.emit({
      type: touch ? "pointerdown" : "pointermove",
      pointerType,
      id: 1,
      x: 200,
      y: 150,
      buttons: touch ? 1 : 0,
    });
    t.frames(18);
    const overlay = t.ui.overlays.parent;
    const tip = overlay.children.find((node) => node.role === "tooltip")!;
    const painted = () => overlay.painted.includes(tip) && !tip.concealed && tip.paint.opacity > 0;
    expect(painted()).toBe(true);
    t.ui.timeScale.set(0);
    visible = false;
    t.frames();
    expect(painted()).toBe(false);
  },
);

test("an assigned gamepad seat shows its focus and tooltip on entry", () => {
  const t = setup(() => Box({}));
  const interaction = createInteraction();
  t.press(790, 590, "mouse");
  t.platform.input.setGamepads([{ index: 1, axes: [0, 0, 0, 0], buttons: [] }]);
  t.ui.mount(() => {
    const scope = FocusScope({ width: 400, padding: 100 }, () =>
      Tooltip(
        { content: "Sword", delay: 0 },
        Box({ width: 60, height: 40, onPress() {}, interaction }),
      ),
    );
    t.ui.multiFocus.register({ playerSlot: 1, scope });
    return scope;
  });
  t.frames();
  expect(interaction.focused()).toBe(true);
  t.frames(2);
  expect(t.tips()).toEqual(["Sword"]);
});

test.each(["single", "seat"] as const)(
  "mouse-opened %s focus stays hidden until navigation",
  (mode) => {
    const t = setup(() => Box({}));
    const interaction = createInteraction();
    t.press(790, 590, "mouse");
    t.ui.mount(() => {
      const scope = FocusScope({ width: 400, padding: 100 }, () =>
        Tooltip(
          { content: "Shield", delay: 0 },
          Box({ width: 60, height: 40, onPress() {}, autoFocus: true, interaction }),
        ),
      );
      if (mode === "seat")
        t.ui.multiFocus.register({ playerSlot: 0, scope, keyboard: { kind: "navigation" } });
      return scope;
    });
    t.frames(3);
    expect(interaction.focused()).toBe(false);
    expect(t.tips()).toEqual([]);
    t.key("ArrowDown");
    t.frames(2);
    expect(interaction.focused()).toBe(true);
    expect(t.tips()).toEqual(["Shield"]);
  },
);

test.each([
  ["desktop", false],
  ["touch-primary", true],
] as const)("boot focus follows the %s platform hint", (_platform, touchPrimary) => {
  const interaction = createInteraction();
  const t = setup(
    () => FocusScope({}, () => Box({ width: 60, height: 40, onPress() {}, interaction })),
    touchPrimary,
  );
  expect(interaction.focused()).toBe(!touchPrimary);
  t.key("ArrowDown");
  expect(interaction.focused()).toBe(true);
});

describe("tooltip groups", () => {
  test("the next tip of a group opens at once, and waits again once the group has cooled", () => {
    const nodes: UiNode[] = [];
    let group!: TooltipGroup;
    const t = setup(() => {
      group = createTooltipGroup(useUi(), { skipDelay: 0.3 });
      return items(group, nodes);
    });
    t.hover(nodes[0]);
    expect(framesUntil(t, 60)).toBeWithin(26, 40);
    t.hover(nodes[1]);
    expect(framesUntil(t, 60)).toBeLessThanOrEqual(2);
    expect(t.tips()).toEqual(["Shield"]);
    t.hover(undefined);
    t.frames(40);
    expect(t.tips()).toEqual([]);
    t.hover(nodes[0]);
    expect(framesUntil(t, 60)).toBeWithin(26, 40);
  });

  test("without a group each tip waits for its delay", () => {
    const nodes: UiNode[] = [];
    const t = setup(() => items(undefined, nodes));
    t.hover(nodes[0]);
    expect(framesUntil(t, 60)).toBeWithin(26, 40);
    t.hover(nodes[1]);
    expect(framesUntil(t, 60)).toBeWithin(26, 40);
  });

  test("details off hides tips opened by focus, not those of the mouse; a named shortcut turns them back on", () => {
    const nodes: UiNode[] = [];
    let group!: TooltipGroup;
    const t = setup(() => {
      group = createTooltipGroup(useUi());
      return TooltipGroupProvider(group, () =>
        FocusScope({}, () => {
          useUi().focus.bindShortcuts({ details: group.shortcut({ keys: ["KeyT"] }) });
          return Column({ padding: 100, gap: 40 }, [
            Tooltip(
              { content: "Sword", delay: 0.1 },
              (nodes[0] = Box({ width: 60, height: 40, onPress() {} })),
            ),
            Tooltip(
              { content: "Shield", delay: 0.1 },
              (nodes[1] = Box({ width: 60, height: 40, onPress() {} })),
            ),
          ]);
        }),
      );
    });
    t.key("ArrowDown");
    t.frames(20);
    expect(t.tips().length).toBe(1);
    t.key("KeyT");
    t.frames(5);
    expect(group.details()).toBe(false);
    expect(t.tips()).toEqual([]);
    // The mouse still shows its tip.
    t.hover(nodes[1]);
    t.frames(20);
    expect(t.tips()).toEqual(["Shield"]);
    t.hover(undefined);
    t.frames(20);
    t.key("KeyT");
    t.frames(20);
    expect(group.details()).toBe(true);
    expect(t.tips().length).toBe(1);
  });

  test("each seat has details of its own", () => {
    const panels: UiNode[] = [];
    let group!: TooltipGroup;
    const t = setup(() => {
      group = createTooltipGroup(useUi());
      return Row(
        {},
        ["Left", "Right"].map(
          (name, seat) =>
            (panels[seat] = Box(
              { width: 400, height: 600, padding: 100 },
              Tooltip(
                { content: name, delay: 0.1, group },
                Box({ width: 60, height: 40, onPress() {}, autoFocus: true }),
              ),
            )),
        ),
      );
    });
    for (const seat of [0, 1] as const) {
      t.ui.multiFocus.register({
        playerSlot: seat,
        scope: panels[seat]!,
        navigation:
          seat === 0
            ? { directions: { KeyS: "down" }, confirm: ["KeyF"], back: ["KeyQ"] }
            : { directions: { ArrowDown: "down" }, confirm: ["Enter"], back: ["Escape"] },
        shortcuts: { details: group.shortcut({ keys: [seat === 0 ? "KeyT" : "KeyY"] }, seat) },
      });
    }
    t.key("KeyS");
    t.key("ArrowDown");
    t.frames(20);
    expect(t.tips().sort()).toEqual(["Left", "Right"]);
    t.key("KeyT");
    t.frames(5);
    expect(group.details(0)).toBe(false);
    expect(group.details(1)).toBe(true);
    expect(t.tips()).toEqual(["Right"]);
  });

  test("a seat that leaves while its tip is open does not keep its later tips from waiting", () => {
    let panel!: UiNode;
    let group!: TooltipGroup;
    const keys = { directions: { KeyS: "down" }, confirm: ["KeyF"], back: ["KeyQ"] } as const;
    const t = setup(() => {
      group = createTooltipGroup(useUi(), { skipDelay: 0.3 });
      return (panel = Box(
        { width: 400, height: 600, padding: 100 },
        Tooltip(
          { content: "Sword", delay: 0.5, group },
          Box({ width: 60, height: 40, onPress() {}, autoFocus: true }),
        ),
      ));
    });
    t.ui.multiFocus.register({ playerSlot: 0, scope: panel, navigation: keys });
    t.key("KeyS");
    expect(framesUntil(t, 60)).toBeWithin(26, 40);
    t.ui.multiFocus.release(0);
    t.frames(120);
    expect(t.tips()).toEqual([]);
    t.ui.multiFocus.register({ playerSlot: 0, scope: panel, navigation: keys });
    t.key("KeyS");
    expect(framesUntil(t, 60)).toBeWithin(26, 40);
  });

  test("a click closes a tip until the mouse leaves its anchor", () => {
    const nodes: UiNode[] = [];
    const t = setup(() => items(undefined, nodes));
    t.hover(nodes[0]);
    expect(framesUntil(t, 60)).toBeWithin(26, 40);
    t.click(nodes[0]!);
    t.frames(60);
    expect(t.tips()).toEqual([]);
    t.hover(undefined);
    t.frames(2);
    t.hover(nodes[0]);
    expect(framesUntil(t, 60)).toBeWithin(26, 40);
  });

  test.each(["mouse beside the child", "pen on the child"] as const)(
    "a press by the %s does not keep focus from showing the tip",
    (how) => {
      let child!: UiNode;
      let wrapper!: UiNode;
      const t = setup(() =>
        FocusScope({}, () =>
          Column({ width: 400, padding: 20 }, [
            (wrapper = Tooltip(
              { content: "Sword", delay: 0.1 },
              (child = Box({ width: 60, height: 40, onPress() {} })),
            )),
          ]),
        ),
      );
      const w = t.ui.rectOf(wrapper);
      const c = t.ui.rectOf(child);
      const [x, y, pointerType] =
        how === "pen on the child"
          ? [c.x + 30, c.y + 20, "pen" as const]
          : [w.x + w.width - 20, w.y + 20, "mouse" as const];
      t.press(x, y, pointerType);
      t.hover(undefined);
      t.frames(5);
      t.key("ArrowDown");
      expect(t.ui.focus.focused).toBe(child);
      expect(framesUntil(t, 30)).toBeLessThanOrEqual(15);
    },
  );
});
