import { afterAll, describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render } from "@takten/render";
import { textPlugin } from "@takten/text";
import { UiApi, signal, uiPlugin, type InspectedNode, type UiNode } from "@takten/ui";
import {
  LEGENDS,
  actorCallsign,
  selectLegend,
  selectedLegend,
  selectionStage,
  setSelectionStage,
} from "../legends";
import { royaleLegendSelect } from "./legendSelect";
import type { Prompts } from "./shared";

function createPrompts(): Prompts {
  return {
    label: (en) => en,
    touch: () => false,
    pad: () => false,
  };
}

function createTestUi(width = 1280, height = 720) {
  const platform = headlessForTests({
    viewport: {
      width,
      height,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      occluded: [],
    },
  });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform, scale: 1 })),
  );
  app.get(Render).resize(width, height, 1);
  return { ui: app.get(UiApi), app };
}

function collectNodes(root: UiNode, pred: (n: UiNode) => boolean, out: UiNode[] = []): UiNode[] {
  if (pred(root)) out.push(root);
  for (const c of root.children) collectNodes(c, pred, out);
  return out;
}

function collectText(root: UiNode): string[] {
  return collectNodes(root, (n) => n.text !== undefined).map((n) => n.text!.value);
}

function findInspect(
  root: InspectedNode,
  pred: (n: InspectedNode) => boolean,
  out: InspectedNode[] = [],
): InspectedNode[] {
  if (pred(root)) out.push(root);
  for (const c of root.children) findInspect(c, pred, out);
  return out;
}

function rectsOverlap(a: InspectedNode["rect"], b: InspectedNode["rect"]): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

afterAll(() => {
  selectLegend("ranger");
  setSelectionStage("lobby");
});

describe("Apex SELECT LEGEND (deploy) vs LEGENDS (lobby)", () => {
  test("deploy mode renders kinetic timer bar, bottom-center roster, bottom-left squad strip & truthful kit with zero overlap", () => {
    const { ui } = createTestUi(1280, 720);
    const sec = signal(8);
    let lockedId = "";
    const unmount = ui.mount(
      () =>
        royaleLegendSelect({
          prompts: createPrompts(),
          mode: "deploy",
          selectedModeLabel: () => "Duos",
          countdownSec: sec,
          onLockIn: (legend) => {
            lockedId = legend.id;
          },
          onBack: () => {},
        }),
      { safeArea: false },
    );

    try {
      for (let i = 0; i < 16; i++) ui.update(1 / 60);
      const texts = collectText(ui.root).join(" | ");

      // 1. Top header + kinetic countdown numerals (no circle spinner arc!)
      expect(texts).toContain("SELECT LEGEND");
      expect(texts).toContain("DUOS");
      expect(texts).toContain("08s");
      const timerArcs = collectNodes(
        ui.root,
        (n) => n.vector !== undefined && n.vector.kind === "arc",
      );
      expect(timerArcs).toHaveLength(0);

      // 2. Bottom-left Squad Pick Strip (Duos shows slot 01 + 02)
      expect(texts).toContain("YOU ARE PICKING · 1ST");
      expect(texts).toContain("01 · YOU");
      expect(texts).toContain("02 · SQUADMATE");

      // 3. Truthful kit callouts (NO fabricated ability names!)
      expect(texts).toContain("SIGNATURE");
      expect(texts).toContain("Relay Assault Carbine");
      expect(texts).not.toContain("Highland Strike");
      expect(texts).not.toContain("Aegis Triage");
      expect(texts).not.toContain("Horizon Optics");

      // 4. Spatial non-overlap & Apex composition at 1280x720
      const tree = ui.inspect();
      const headerNode = findInspect(tree, (n) => n.text === "SELECT LEGEND")[0]!;
      const heroNameNode = findInspect(tree, (n) => n.text === "RANGER")[0]!;
      const cardNodes = (["ranger", "warden", "kestrel", "bastion"] as const).map(
        (id) => findInspect(tree, (n) => n.focusId === `legend-card-${id}`)[0]!,
      );
      const squadStripText = findInspect(tree, (n) => n.text === "01 · YOU")[0]!;
      const lockInBtn = findInspect(tree, (n) => n.label === "Lock In")[0]!;
      const backBtn = findInspect(tree, (n) => n.label === "Back")[0]!;

      // Roster tiles sit bottom-center horizontally centered and completely above bottom strip
      const rosterLeft = Math.min(...cardNodes.map((n) => n.rect.x));
      const rosterRight = Math.max(...cardNodes.map((n) => n.rect.x + n.rect.width));
      const rosterCenter = (rosterLeft + rosterRight) / 2;
      expect(Math.abs(rosterCenter - 640)).toBeLessThan(20);
      for (const card of cardNodes) {
        expect(card.rect.y).toBeGreaterThan(heroNameNode.rect.y + heroNameNode.rect.height);
        expect(card.rect.y + card.rect.height).toBeLessThanOrEqual(lockInBtn.rect.y);
        expect(card.rect.y + card.rect.height).toBeLessThanOrEqual(squadStripText.rect.y);
      }

      // Squad strip, Back, and Lock-In stay disjoint and inside 1280x720
      expect(rectsOverlap(squadStripText.rect, lockInBtn.rect)).toBe(false);
      expect(rectsOverlap(backBtn.rect, lockInBtn.rect)).toBe(false);
      expect(headerNode.rect.y).toBeGreaterThanOrEqual(0);
      expect(lockInBtn.rect.x + lockInBtn.rect.width).toBeLessThanOrEqual(1280);
      expect(lockInBtn.rect.y + lockInBtn.rect.height).toBeLessThanOrEqual(720);

      // 5. Urgency countdown update & Lock-In checkmark confirmation
      sec.set(2);
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).toContain("02s");

      ui.focus.byId("legend-card-bastion")!.on.onPress?.();
      ui.update(1 / 60);
      expect(selectedLegend()).toBe("bastion");
      expect(collectText(ui.root).join(" | ")).toContain("Flurry Kinetic SMG");

      collectNodes(ui.root, (n) => n.label === "Lock In")[0]!.on.onPress?.();
      ui.update(1 / 60);
      expect(lockedId).toBe("bastion");
      expect(collectText(ui.root).join(" | ")).toContain("01 · LOCKED IN");
    } finally {
      selectLegend("ranger");
      unmount();
    }
  });

  test("lobby mode contrasts cleanly with deploy mode and omits timer bar & squad pick strip", () => {
    const { ui } = createTestUi(1280, 720);
    const unmount = ui.mount(
      () =>
        royaleLegendSelect({
          prompts: createPrompts(),
          mode: "lobby",
          onLockIn: () => {},
          onBack: () => {},
        }),
      { safeArea: false },
    );

    try {
      ui.update(1 / 60);
      const texts = collectText(ui.root).join(" | ");
      expect(texts).not.toContain("SELECT LEGEND");
      expect(texts).not.toContain("YOU ARE PICKING");
      expect(texts).toContain("RANGER");
      expect(texts).toContain("Relay Assault Carbine");

      // Selection stage signal updates cleanly
      setSelectionStage("selecting");
      expect(selectionStage()).toBe("selecting");
      setSelectionStage("lobby");
      expect(selectionStage()).toBe("lobby");
    } finally {
      unmount();
    }
  });

  test("LEGENDS carry truthful Suncrest kit descriptions and deterministic actorCallsign", () => {
    const allText = LEGENDS.flatMap((l) => [
      l.passive.titleEn,
      l.passive.descEn,
      l.tactical.titleEn,
      l.tactical.descEn,
      l.ultimate.titleEn,
      l.ultimate.descEn,
    ]).join(" | ");
    expect(allText).not.toContain("Highland Strike");
    expect(allText).not.toContain("Aegis Triage");
    expect(allText).not.toContain("Horizon Optics");
    expect(allText).toContain("Wall-Climb & Mantle");
    expect(allText).toContain("Slide-Jump & Tap-Strafe");

    expect(actorCallsign(101, 101)).toBe("RANGER");
    expect(actorCallsign(0)).toBe("OPERATOR");
    expect(actorCallsign(26)).toMatch(/^[A-Z]+-\d{2}$/);
    expect(actorCallsign(26)).toBe(actorCallsign(26));
  });
});
