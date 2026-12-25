import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import type { View3D } from "@takten/render";
import type { TablesApi } from "@takten/tables";
import type { UiChild } from "@takten/ui";
import { royaleCombatHud } from "./combatHud";
import { royaleHealWheel } from "./healWheel";
import { royaleInventoryPanel } from "./inventoryPanel";
import {
  createReticleOverlay,
  type AimOverlaySample,
  type RoyaleReticleOverlayHandle,
} from "./reticles";
import {
  createPanelController,
  type LocalTacticalPing,
  type PanelController,
  type Prompts,
  type RoyaleCueHooks,
  type RoyaleUiCommands,
} from "./shared";
import { royaleSpectateRecap, type RecapPageView } from "./spectateRecap";
import { royaleSummaryOverlay, type RoyaleSummaryView } from "./summary";
import { royaleTacticalMap } from "./tacticalMap";

export * from "./shared";
export * from "./icons";
export * from "./legendSelect";
export * from "./championIntro";
export * from "./combatHud";
export * from "./inventoryCompare";
export * from "./inventoryPanel";
export * from "./healWheel";
export * from "./reticles";
export * from "./recoveryRing";
export * from "./spectateRecap";
export * from "./summary";
export * from "./tacticalMap";

export interface RoyaleHudOptions {
  readonly app?: App;
  readonly world: World;
  readonly tables: TablesApi;
  readonly match: () => EntityId;
  readonly actor: () => EntityId;
  readonly step: () => number;
  readonly view: () => View3D | undefined;
  readonly aimSample: () => AimOverlaySample | undefined;
  readonly prompts: Prompts;
  readonly commands: RoyaleUiCommands;
  readonly cues?: RoyaleCueHooks;
  readonly panels?: PanelController;
  readonly readRecap?: (life: number, offset: number) => RecapPageView | undefined;
  readonly disclose?: (otherActor: number) => boolean;
  readonly summary?: () => RoyaleSummaryView | undefined;
  readonly revivesOf?: (actorId: number) => number;
  readonly adsToggle?: () => boolean;
  readonly activeSlotOverride?: () => "primary" | "secondary" | "holstered" | undefined;
  readonly localPing?: () => LocalTacticalPing | undefined;
}

export interface RoyaleHudHandle {
  readonly panels: PanelController;
  readonly reticles: RoyaleReticleOverlayHandle;
  readonly children: UiChild;
}

/**
 * Composes all Royale HUD & UI layers (dual reticles & ADS overlay, minimap & 512 m tactical map,
 * quick-heal & 5-item radial wheel, recovery progress ring & live teammate spectating + Death Recap,
 * Apex slot-grid inventory & death-box panel, and Squad Eliminated / Champion summary).
 */
export function createRoyaleHud(options: RoyaleHudOptions): RoyaleHudHandle {
  const panels = options.panels ?? createPanelController();
  const reticles = createReticleOverlay({
    app: options.app,
    world: options.world,
    tables: options.tables,
    actor: options.actor,
    step: options.step,
    view: options.view,
    sample: options.aimSample,
    prompts: options.prompts,
    panels,
    commands: options.commands,
    cues: options.cues,
    localPing: options.localPing,
  });

  const children: UiChild = [
    reticles.node,
    royaleTacticalMap({
      app: options.app,
      world: options.world,
      tables: options.tables,
      match: options.match,
      actor: options.actor,
      step: options.step,
      prompts: options.prompts,
      panels,
      cues: options.cues,
      commands: options.commands,
      localPing: options.localPing,
    }),
    royaleCombatHud({
      app: options.app,
      world: options.world,
      tables: options.tables,
      match: options.match,
      actor: options.actor,
      step: options.step,
      prompts: options.prompts,
      panels,
      commands: options.commands,
      adsToggle: options.adsToggle,
      activeSlotOverride: options.activeSlotOverride,
    }),
    royaleHealWheel({
      world: options.world,
      tables: options.tables,
      actor: options.actor,
      step: options.step,
      prompts: options.prompts,
      panels,
      commands: options.commands,
      anchorLeft: 296,
      anchorBottom: 14,
    }),
    royaleSpectateRecap({
      app: options.app,
      world: options.world,
      tables: options.tables,
      match: options.match,
      actor: options.actor,
      step: options.step,
      prompts: options.prompts,
      panels,
      commands: options.commands,
      cues: options.cues,
      readRecap: options.readRecap,
      disclose: options.disclose,
    }),
    royaleInventoryPanel({
      world: options.world,
      tables: options.tables,
      actor: options.actor,
      prompts: options.prompts,
      panels,
      commands: options.commands,
    }),
    royaleSummaryOverlay({
      world: options.world,
      match: options.match,
      actor: options.actor,
      prompts: options.prompts,
      panels,
      commands: options.commands,
      summary: options.summary,
      revivesOf: options.revivesOf,
    }),
  ];

  return { panels, reticles, children };
}
