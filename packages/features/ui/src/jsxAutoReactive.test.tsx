import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";

import {
  Box,
  For,
  Icon,
  icons,
  Image,
  Index,
  Show,
  signal,
  Switch,
  Text,
  UiApi,
  uiPlugin,
  type ForProps,
  type IndexProps,
  type Reactive,
  type Style,
  type UiChild,
  type UiNode,
  type UiTextNode,
} from "./index";
import { jsx, jsxs } from "./jsx-runtime";
import { jsxDEV } from "./jsx-dev-runtime";

const STEP = 1 / 60;

function mountView(view: () => UiChild) {
  const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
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
      app.frame(STEP + 1e-9);
    }
  };
  ui.mount(view);
  frames();
  return { app, platform, ui, frames };
}

describe("JSX runtimes auto-reactive support", () => {
  test("normalizes reactive style property objects without re-evaluating static sibling keys", () => {
    const hp = signal(1);
    let boxNode!: UiNode;
    let staticStyleReads = 0;
    const readStaticPadding = () => {
      staticStyleReads++;
      return 8;
    };

    const { frames } = mountView(() =>
      jsx(Box, {
        ref: (n: UiNode) => {
          boxNode = n;
        },
        style: {
          width: (() => hp() * 200) as unknown as number,
          padding: readStaticPadding(),
        },
      }),
    );

    expect(boxNode.box.width).toBe(200);
    expect(boxNode.layout.padding.left).toBe(8);
    expect(staticStyleReads).toBe(1);

    hp.set(0.5);
    frames();
    expect(boxNode.box.width).toBe(100);
    expect(boxNode.layout.padding.left).toBe(8);
    expect(staticStyleReads).toBe(1);
  });

  test("supports reactive style arrays, hoverStyle objects, and mixed/nested reactive thunks alongside manual () => props", () => {
    const hp = signal(1);
    const active = signal(false);
    const open = signal(true);
    const tab = signal<"a" | "b">("a");
    const items = signal(["one", "two"]);
    const baseStyle: Style = { height: 40, background: "surface" };

    let arrayBox!: UiNode;
    let manualBox!: UiNode;
    let mixedText!: UiTextNode;
    let passedText!: UiTextNode;
    let showHolder!: UiNode;
    let switchHolder!: UiNode;
    let forHolder!: UiNode;
    let indexHolder!: UiNode;

    function ForwardedCard(props: {
      readonly label: Reactive<string>;
      readonly w: Reactive<number>;
    }) {
      return jsxs(Box, {
        width: () => props.w as unknown as number,
        children: [
          jsx(Text, {
            ref: (n: UiTextNode) => {
              passedText = n;
            },
            children: () => props.label as unknown as string,
          }),
        ],
      });
    }

    const { frames } = mountView(() => [
      jsx(Box, {
        ref: (n: UiNode) => {
          arrayBox = n;
        },
        style: [
          baseStyle,
          {
            width: (() => hp() * 120) as unknown as number,
            padding: 6,
          },
        ],
        hoverStyle: {
          opacity: (() => (active() ? 0.5 : 1)) as unknown as number,
          borderWidth: 2,
        },
      }),
      jsx(Box, {
        ref: (n: UiNode) => {
          manualBox = n;
        },
        width: () => hp() * 80,
      }),
      jsxs(Text, {
        ref: (n: UiTextNode) => {
          mixedText = n;
        },
        children: ["HP: ", () => Math.round(hp() * 100)],
      }),
      jsx(ForwardedCard, {
        label: () => `W=${Math.round(hp() * 100)}`,
        w: () => hp() * 300,
      }),
      jsx(Box, {
        ref: (n: UiNode) => {
          showHolder = n;
        },
        children: jsx(Show, {
          when: (() => open) as unknown as boolean,
          children: jsx(Text, { children: "Shown" }),
        }),
      }),
      jsx(Box, {
        ref: (n: UiNode) => {
          switchHolder = n;
        },
        children: jsx(Switch, {
          value: (() => tab) as unknown as "a" | "b",
          cases: {
            a: jsx(Text, { children: "CaseA" }),
            b: jsx(Text, { children: "CaseB" }),
          },
        }),
      }),
      jsx(Box, {
        ref: (n: UiNode) => {
          forHolder = n;
        },
        children: jsx<ForProps<string>>(For as (props: ForProps<string>) => UiChild, {
          each: () => items as unknown as readonly string[],
          children: (item) => jsx(Text, { children: item }),
        }),
      }),
      jsx(Box, {
        ref: (n: UiNode) => {
          indexHolder = n;
        },
        children: jsx<IndexProps<string>>(Index as (props: IndexProps<string>) => UiChild, {
          each: () => items as unknown as readonly string[],
          children: (item) => jsx(Text, { children: item }),
        }),
      }),
    ]);

    expect(arrayBox.box.width).toBe(120);
    expect(arrayBox.box.height).toBe(40);
    expect(arrayBox.layout.padding.left).toBe(6);
    expect(arrayBox.sources.hover?.opacity).toBe(1);
    expect(arrayBox.sources.hover?.borderWidth).toBe(2);
    expect(manualBox.box.width).toBe(80);
    expect(mixedText.text.value).toBe("HP: 100");
    expect(passedText.text.value).toBe("W=100");
    expect(passedText.parent!.box.width).toBe(300);
    expect(showHolder.children.map((c) => c.text?.value)).toEqual(["Shown"]);
    expect(switchHolder.children.map((c) => c.text?.value)).toEqual(["CaseA"]);
    expect(forHolder.children.map((c) => c.text?.value)).toEqual(["one", "two"]);
    expect(indexHolder.children.map((c) => c.text?.value)).toEqual(["one", "two"]);

    hp.set(0.5);
    active.set(true);
    open.set(false);
    tab.set("b");
    items.set(["alpha"]);
    frames();

    expect(arrayBox.box.width).toBe(60);
    expect(arrayBox.sources.hover?.opacity).toBe(0.5);
    expect(manualBox.box.width).toBe(40);
    expect(mixedText.text.value).toBe("HP: 50");
    expect(passedText.text.value).toBe("W=50");
    expect(passedText.parent!.box.width).toBe(150);
    expect(showHolder.children.length).toBe(0);
    expect(switchHolder.children.map((c) => c.text?.value)).toEqual(["CaseB"]);
    expect(forHolder.children.map((c) => c.text?.value)).toEqual(["alpha"]);
    expect(indexHolder.children.map((c) => c.text?.value)).toEqual(["alpha"]);
  });

  test("jsxDEV preserves debugSource line/column when normalizing reactive style objects", () => {
    const hp = signal(1);
    let devBox!: UiNode;

    const { frames } = mountView(() =>
      jsxDEV(
        Box,
        {
          ref: (n: UiNode) => {
            devBox = n;
          },
          style: {
            width: (() => hp() * 100) as unknown as number,
            padding: 4,
          },
        },
        undefined,
        false,
        { fileName: "Hud.tsx", lineNumber: 17, columnNumber: 5 },
      ),
    );

    expect(devBox.debugSource).toEqual({ file: "Hud.tsx", line: 17, column: 5 });
    expect(devBox.box.width).toBe(100);

    hp.set(0.25);
    frames();
    expect(devBox.box.width).toBe(25);
  });

  test("flattens array results returned by reactive style thunks before merging styles", () => {
    const hp = signal(1);
    const extra = signal<readonly Style[]>([{ padding: 10 }, { height: 44 }]);
    let boxNode!: UiNode;

    const { frames } = mountView(() =>
      jsx(Box, {
        ref: (n: UiNode) => {
          boxNode = n;
        },
        style: (() => [...extra(), { width: hp() * 100 }]) as unknown as Style,
      }),
    );

    expect(boxNode.box.width).toBe(100);
    expect(boxNode.box.height).toBe(44);
    expect(boxNode.layout.padding.left).toBe(10);

    hp.set(0.5);
    extra.set([{ padding: 16 }, { height: 60 }]);
    frames();
    expect(boxNode.box.width).toBe(50);
    expect(boxNode.box.height).toBe(60);
    expect(boxNode.layout.padding.left).toBe(16);
  });

  test("does not wrap custom component callback props or invoke callback functions stored inside Signals", () => {
    let customLabelResult = "";
    let customColorResult = "";
    let customScaleResult = 0;
    let customStyleFnResult = 0;
    let signalCallbackCalls = 0;

    function CustomWidget(props: {
      readonly label: (v: string) => string;
      readonly color: (s: string) => string;
      readonly scale: (n: number) => number;
      readonly style: { readonly width: (x: number) => number };
      readonly hp: number;
    }) {
      customLabelResult = props.label("HP");
      customColorResult = props.color("accent");
      customScaleResult = props.scale(3);
      customStyleFnResult = props.style.width(50);
      return jsx(Text, { children: () => `${customLabelResult}:${props.hp}` });
    }

    const hp = signal(100);
    const cbSig = signal<(() => void) | undefined>(() => {
      signalCallbackCalls++;
    });
    const state = { cbSig };
    let shownHolder!: UiNode;

    const { frames } = mountView(() => [
      jsx(CustomWidget, {
        label: (v: string) => `${v}!`,
        color: (s: string) => `${s}-ok`,
        scale: (n: number) => n * 2,
        style: { width: (x: number) => x * 4 },
        __takten_get_hp: () => hp(),
      } as unknown as Parameters<typeof CustomWidget>[0]),
      jsx(Box, {
        ref: (n: UiNode) => {
          shownHolder = n;
        },
        children: jsx(Show, {
          when: (() => state.cbSig) as unknown as () => void,
          children: jsx(Text, { children: "Active" }),
        }),
      }),
    ]);

    expect(customLabelResult).toBe("HP!");
    expect(customColorResult).toBe("accent-ok");
    expect(customScaleResult).toBe(6);
    expect(customStyleFnResult).toBe(200);
    expect(signalCallbackCalls).toBe(0);
    expect(shownHolder.children.map((c) => c.text?.value)).toEqual(["Active"]);

    cbSig.set(undefined);
    frames();
    expect(signalCallbackCalls).toBe(0);
    expect(shownHolder.children.length).toBe(0);
  });

  test("materializeJsx preserves lazy __takten_get_* descriptors when wrapping custom component ref", () => {
    const hp = signal(1);
    let cardNode!: UiNode;

    function MyCard(props: { readonly hp: number }) {
      return jsx(Box, { width: () => props.hp * 200 });
    }

    const { frames } = mountView(() =>
      jsx(MyCard, {
        ref: (n: UiNode) => {
          cardNode = n;
        },
        __takten_get_hp: () => hp(),
      } as unknown as Parameters<typeof MyCard>[0]),
    );

    expect(cardNode.box.width).toBe(200);
    hp.set(0.5);
    frames();
    expect(cardNode.box.width).toBe(100);
  });

  test("unwraps Signals passed via member access to Icon.name and Image.src", () => {
    const iconSig = signal<"check" | "close">("check");
    const srcSig = signal(1);
    const state = { icon: iconSig, src: srcSig };
    let iconNode!: UiNode;
    let imageNode!: UiNode;

    const { frames } = mountView(() => [
      jsx(Icon, {
        ref: (n: UiNode) => {
          iconNode = n;
        },
        name: (() => state.icon) as unknown as "check" | "close",
      }),
      jsx(Image, {
        ref: (n: UiNode) => {
          imageNode = n;
        },
        src: (() => state.src) as unknown as number,
      }),
    ]);

    expect(iconNode.icon).toBe(icons.check);
    expect(imageNode.image?.texture).toBe(1);

    iconSig.set("close");
    srcSig.set(2);
    frames();
    expect(iconNode.icon).toBe(icons.close);
    expect(imageNode.image?.texture).toBe(2);
  });
});
