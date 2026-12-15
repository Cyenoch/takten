import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { configureLogging, ringSink } from "@takten/log";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";

import {
  Box,
  Show,
  Text,
  UiApi,
  createUiNodeTimelineAdapter,
  signal,
  uiPlugin,
  watch,
  type UiNode,
} from "./index";

const STEP = 1 / 60;

function setupUi() {
  const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform })),
  );
  const ui = app.get(UiApi);
  const frames = (n = 1, dt = STEP) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(dt * 1000);
      app.frame(dt);
    }
  };
  return { app, ui, frames };
}

describe("@takten/ui createUiNodeTimelineAdapter", () => {
  test("drives TSX UiNodes with zero per-frame signal writes, layout passes, or dev warnings", () => {
    const sink = ringSink();
    configureLogging({ level: "warning", sinks: [sink] });
    const { ui, frames } = setupUi();

    const sig = signal(1, { name: "bannerHint" });
    let watchRuns = 0;
    let cardNode!: UiNode;
    let focusBadgeNode!: UiNode;

    ui.mount(() => {
      watch(() => {
        sig();
        watchRuns++;
      });
      return (
        <Box>
          <Box
            sourceId="card"
            width={120}
            height={40}
            ref={(n) => {
              cardNode = n;
            }}
          >
            <Text>{() => `hint:${sig()}`}</Text>
          </Box>
          <Box
            focusId="badge"
            width={20}
            height={20}
            ref={(n) => {
              focusBadgeNode = n;
            }}
          />
        </Box>
      );
    });
    frames(2);
    const initialWatchRuns = watchRuns;

    const adapter = createUiNodeTimelineAdapter({ ui });
    const colorBuf: [number, number, number, number] = [0, 0, 0, 1];

    for (let i = 1; i <= 60; i++) {
      const t = i / 60;
      colorBuf[0] = Math.round((1 - t) * 255);
      colorBuf[2] = Math.round(t * 255);
      adapter.beginApply();
      adapter.apply({ kind: "ui", id: "card", property: "x" }, 120 * t, {
        timeline: "ui-intro.timeline.json",
        time: t,
        scrub: false,
        valueType: "number",
      });
      adapter.apply({ kind: "ui", id: "card", property: "rotation" }, 1.5 * t, {
        timeline: "ui-intro.timeline.json",
        time: t,
        scrub: false,
        valueType: "number",
      });
      adapter.apply({ kind: "ui", id: "card", property: "opacity" }, 0.2 + 0.8 * t, {
        timeline: "ui-intro.timeline.json",
        time: t,
        scrub: false,
        valueType: "number",
      });
      adapter.apply({ kind: "ui", id: "card", property: "color" }, colorBuf, {
        timeline: "ui-intro.timeline.json",
        time: t,
        scrub: false,
        valueType: "colorAlpha",
      });
      adapter.apply({ kind: "ui", id: "card", property: "visible" }, t < 0.5 || t >= 0.8, {
        timeline: "ui-intro.timeline.json",
        time: t,
        scrub: false,
        valueType: "discrete",
      });
      adapter.apply({ kind: "ui", id: "badge", property: "reveal" }, t, {
        timeline: "ui-intro.timeline.json",
        time: t,
        scrub: false,
        valueType: "number",
      });
      frames(1);
      expect(ui.lastPlacements).toBe(0);
    }

    expect(watchRuns).toBe(initialWatchRuns);
    expect(sink.records().filter((r) => r.level === "warning")).toEqual([]);
    expect(cardNode.paint.x).toBeCloseTo(120, 6);
    expect(cardNode.paint.rotate).toBeCloseTo(1.5, 6);
    expect(cardNode.paint.opacity).toBeCloseTo(1, 6);
    expect(cardNode.concealed).toBe(false);
    expect(focusBadgeNode.paint.reveal).toBeCloseTo(1, 6);

    // Midpoint visibility false hides node cleanly
    adapter.apply({ kind: "ui", id: "card", property: "visible" }, false, {
      timeline: "ui-intro.timeline.json",
      time: 0.5,
      scrub: true,
      valueType: "discrete",
    });
    expect(cardNode.concealed).toBe(true);
  });

  test("handles pre-styled nodes, mid-timeline unmount, and missing target errors cleanly", () => {
    const { ui, frames } = setupUi();
    const visible = signal(true);

    let preStyledNode!: UiNode;
    ui.mount(() => (
      <Box>
        <Box
          sourceId="pre"
          width={40}
          height={20}
          ref={(n) => {
            preStyledNode = n;
          }}
        />
        <Show when={visible}>{() => <Box sourceId="ephemeral" width={20} height={20} />}</Show>
      </Box>
    ));

    expect(preStyledNode.styled).toBeFalsy();
    const adapter = createUiNodeTimelineAdapter({ ui });
    adapter.beginApply();
    adapter.apply({ kind: "ui", id: "pre", property: "x" }, 42, {
      timeline: "t.json",
      time: 0,
      scrub: true,
      valueType: "number",
    });
    adapter.apply({ kind: "ui", id: "ephemeral", property: "opacity" }, 1, {
      timeline: "t.json",
      time: 0,
      scrub: true,
      valueType: "number",
    });
    frames(1);
    expect(preStyledNode.styled).toBe(true);
    expect(preStyledNode.paint.x).toBe(42);

    // Unmount ephemeral node mid-timeline -> retires cleanly without throwing
    visible.set(false);
    frames(2);
    expect(() =>
      adapter.apply({ kind: "ui", id: "ephemeral", property: "opacity" }, 0.5, {
        timeline: "t.json",
        time: 0.5,
        scrub: false,
        valueType: "number",
      }),
    ).not.toThrow();

    // Unresolvable target throws with contextual message when missingTarget !== "ignore"
    expect(() =>
      adapter.apply({ kind: "ui", id: "never_existed", property: "x" }, 0, {
        timeline: "t.json",
        time: 0,
        scrub: true,
        valueType: "number",
      }),
    ).toThrow(/cannot resolve target UI node "never_existed"/);
  });

  test("regression: color property detaches from player's reused mutable color buffer across targets", () => {
    const { ui, frames } = setupUi();
    let nodeA!: UiNode;
    let nodeB!: UiNode;
    ui.mount(() => (
      <Box>
        <Box sourceId="a" width={20} height={20} ref={(n) => void (nodeA = n)} />
        <Box sourceId="b" width={20} height={20} ref={(n) => void (nodeB = n)} />
      </Box>
    ));
    frames(1);

    let activeTarget: UiNode = nodeA;
    const adapter = createUiNodeTimelineAdapter({
      targets: () => activeTarget,
    });
    const sharedScratch: [number, number, number, number] = [255, 10, 20, 1];
    adapter.beginApply();
    adapter.apply({ kind: "ui", id: "slot", property: "color" }, sharedScratch, {
      timeline: "t.json",
      time: 0,
      scrub: true,
      valueType: "colorAlpha",
    });

    // Mutate sharedScratch in place and apply to nodeB
    activeTarget = nodeB;
    sharedScratch[0] = 0;
    sharedScratch[1] = 200;
    sharedScratch[2] = 255;
    sharedScratch[3] = 0.5;
    adapter.apply({ kind: "ui", id: "slot", property: "color" }, sharedScratch, {
      timeline: "t.json",
      time: 1,
      scrub: true,
      valueType: "colorAlpha",
    });

    expect(nodeA.paint.color).toEqual([255, 10, 20, 1]);
    expect(nodeA.targets.color).toEqual([255, 10, 20, 1]);
    expect(nodeA.paint.color).not.toBe(nodeA.targets.color);
    expect(nodeB.paint.color).toEqual([0, 200, 255, 0.5]);
    expect(nodeB.paint.color).not.toBe(sharedScratch);
  });
});
