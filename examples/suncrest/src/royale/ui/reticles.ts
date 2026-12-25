import { attachments } from "@project/tables";
import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import { detAtan2, detHypot, type Vec2, type Vec3 } from "@takten/math";
import { project3D, type View3D } from "@takten/render";
import type { TablesApi } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import {
  Box,
  Column,
  FloatingNumberLayer,
  FloatingNumbers,
  Row,
  Show,
  Text,
  Vector,
  onCleanup,
  pollStore,
  signal,
  useUi,
  type Color,
  type UiChild,
  type UiNode,
} from "@takten/ui";
import type { AimSolution } from "../aim";
import { Action, Aim, Motion, OperatorView } from "../control";
import { Damage } from "../events";
import { HitFeedback } from "../firefight";
import { Inventory, Pickup, Weapon } from "../items";
import { Source } from "../layout";
import { Life, Member, RecoveryRight } from "../match";
import { chamferFramePath, slantedPlatePath } from "./icons";
import {
  FULL_TURN,
  TOP_ANGLE,
  createPlacedTransform,
  gold,
  ice,
  itemLabel,
  itemTier,
  lime,
  overlayVector,
  placeTransform,
  setConcealed,
  textMuted,
  textPrimary,
  tierColor,
  type LocalTacticalPing,
  type PanelController,
  type Prompts,
  type RoyaleCueHooks,
  type RoyaleUiCommands,
} from "./shared";

export interface AimOverlaySample {
  /** Raw logical pointer / player reticle coordinates in canvas pixels. */
  readonly raw?: Vec2;
  /** World point seen by the eye ray. */
  readonly eyePoint?: Vec3;
  /** World point struck by the 3D muzzle ray. */
  readonly muzzleEnd?: Vec3;
  /** Effective shot spread in degrees. */
  readonly spread: number;
  /** True when an obstacle blocks the muzzle while the eye sees past it. */
  readonly obstructed?: boolean;
}

export interface HitConfirmationEvent {
  readonly kind: "hit" | "headshot" | "shield_break";
  readonly damage: number;
  readonly occurrence: string;
}

export interface RoyaleReticleOverlayOptions {
  readonly app?: App;
  readonly world: World;
  readonly tables: TablesApi;
  readonly actor: () => EntityId;
  readonly step: () => number;
  readonly view: () => View3D | undefined;
  readonly sample: () => AimOverlaySample | undefined;
  readonly prompts: Prompts;
  readonly panels: PanelController;
  readonly commands?: RoyaleUiCommands;
  readonly cues?: RoyaleCueHooks;
  readonly localPing?: () => LocalTacticalPing | undefined;
  readonly isDisclosed?: (event: ReturnType<typeof Damage.factory>) => boolean;
}

/**
 * Converts an `AimSolution` from `aim.ts` into an `AimOverlaySample` with cover obstruction
 * detection along `solution.direction`. Range clamping, lateral recoil offset, and directional
 * aiming never trigger a false obstruction marker.
 */
export function sampleFromAimSolution(
  solution: AimSolution | undefined,
): AimOverlaySample | undefined {
  if (!solution) return undefined;
  let obstructed = false;
  if (solution.raw !== undefined) {
    const { muzzle, direction, point, end, range } = solution;
    const eyeProj =
      (point.x - muzzle.x) * direction.x +
      (point.y - muzzle.y) * direction.y +
      (point.z - muzzle.z) * direction.z;
    const endProj =
      (end.x - muzzle.x) * direction.x +
      (end.y - muzzle.y) * direction.y +
      (end.z - muzzle.z) * direction.z;
    const expectedDist = Math.min(Math.max(0, eyeProj), range);
    obstructed = expectedDist - endProj > 0.35;
  }
  return {
    raw: solution.raw,
    eyePoint: solution.point,
    muzzleEnd: solution.end,
    spread: solution.spread,
    obstructed,
  };
}

export function formatZoomBadge(opticId: string, zoom: number, prompts: Prompts): string {
  if (opticId === "none") return prompts.label("IRON", "机瞄");
  return `${zoom}×`;
}

// Static retained SVG path geometries — compiled once with zero per-frame tessellation churn.
const EYE_CROSSHAIR_PATH =
  "M -11 -1 L -4 -1 L -4 1 L -11 1 Z M 4 -1 L 11 -1 L 11 1 L 4 1 Z M -1 -11 L 1 -11 L 1 -4 L -1 -4 Z M -1 4 L 1 4 L 1 11 L -1 11 Z";
const EYE_DOT_PATH = "M -1.5 -1.5 L 1.5 -1.5 L 1.5 1.5 L -1.5 1.5 Z";
const MUZZLE_PIP_PATH = "M 0 -4 L 4 0 L 0 4 L -4 0 Z";
const OBSTRUCTION_X_PATH =
  "M -7 -5.5 L -5.5 -7 L 0 -1.5 L 5.5 -7 L 7 -5.5 L 1.5 0 L 7 5.5 L 5.5 7 L 0 1.5 L -5.5 7 L -7 5.5 L -1.5 0 Z";
const HIT_MARKER_PATH =
  "M -10 -8.5 L -8.5 -10 L -3.5 -5 L -5 -3.5 Z M 8.5 -10 L 10 -8.5 L 5 -3.5 L 3.5 -5 Z M -10 8.5 L -5 3.5 L -3.5 5 L -8.5 10 Z M 5 3.5 L 10 8.5 L 8.5 10 L 3.5 5 Z";
const SHIELD_SHATTER_PATH =
  "M 0 -14 L 14 0 L 0 14 L -14 0 Z M 0 -10.5 L -10.5 0 L 0 10.5 L 10.5 0 Z";
const WORLD_PIN_PATH = "M 0 -10 L 7 -2 L 0 8 L -7 -2 Z";
const DAMAGE_ARC_PATH = "M -22 -46 A 50 50 0 0 1 22 -46 L 17 -39 A 42 42 0 0 0 -17 -39 Z";

// Distinct ADS Optic Reticle static paths (zero per-frame tessellation rebuilds!)
const IRON_POST_PATH =
  "M -15 1.5 L -8 1.5 L -8 -3 L -6 -3 L -6 4 L -15 4 Z M 15 1.5 L 8 1.5 L 8 -3 L 6 -3 L 6 4 L 15 4 Z M -1.3 12 L 1.3 12 L 1.3 2.5 L -1.3 2.5 Z";
const IRON_CHEVRON_PATH = "M 0 -4.5 L 4.5 2 L 2 2 L 0 -1.2 L -2 2 L -4.5 2 Z";
const HCOG_DOT_PATH = "M 0 -2.4 L 2.4 0 L 0 2.4 L -2.4 0 Z";
const BRUISER_HOUSING_PATH =
  "M -26 -14 L -19 -14 L -19 -12 L -24 -12 L -24 12 L -19 12 L -19 14 L -26 14 Z M 26 -14 L 19 -14 L 19 -12 L 24 -12 L 24 12 L 19 12 L 19 14 L 26 14 Z";
const BRUISER_RETICLE_PATH =
  "M 0 -4.5 L 7 3.5 L 4.5 3.5 L 0 -1 L -4.5 3.5 L -7 3.5 Z M -18 -0.8 L -8.5 -0.8 L -8.5 0.8 L -18 0.8 Z M 8.5 -0.8 L 18 -0.8 L 18 0.8 L 8.5 0.8 Z";
const RANGER_BRACKETS_PATH =
  "M -32 -20 L -22 -20 L -22 -18 L -30 -18 L -30 18 L -22 18 L -22 20 L -32 20 Z M 32 -20 L 22 -20 L 22 -18 L 30 -18 L 30 18 L 22 18 L 22 20 L 32 20 Z";
const RANGER_CHEVRON_PATH = "M 0 -5 L 7 3 L 4.5 3 L 0 -1.8 L -4.5 3 L -7 3 Z";
const RANGER_BDC_PATH =
  "M -0.6 5 L 0.6 5 L 0.6 34 L -0.6 34 Z M -6 10 L 6 10 L 6 11.2 L -6 11.2 Z M -5 17 L 5 17 L 5 18.2 L -5 18.2 Z M -4 24 L 4 24 L 4 25.2 L -4 25.2 Z M -3 31 L 3 31 L 3 32.2 L -3 32.2 Z M -20 -0.6 L -9 -0.6 L -9 0.6 L -20 0.6 Z M 9 -0.6 L 20 -0.6 L 20 0.6 L 9 0.6 Z";
const SNIPER_CROSSHAIR_PATH =
  "M -220 -0.7 L -7 -0.7 L -7 0.7 L -220 0.7 Z M 7 -0.7 L 220 -0.7 L 220 0.7 L 7 0.7 Z M -0.7 -220 L 0.7 -220 L 0.7 -7 L -0.7 -7 Z M -0.7 7 L 0.7 7 L 0.7 220 L -0.7 220 Z " +
  "M -28 -4 L -26.5 -4 L -26.5 4 L -28 4 Z M -56 -5 L -54.5 -5 L -54.5 5 L -56 5 Z M -84 -4 L -82.5 -4 L -82.5 4 L -84 4 Z " +
  "M 26.5 -4 L 28 -4 L 28 4 L 26.5 4 Z M 54.5 -5 L 56 -5 L 56 5 L 54.5 5 Z M 82.5 -4 L 84 -4 L 84 4 L 82.5 4 Z " +
  "M -4 24 L 4 24 L 4 25.5 L -4 25.5 Z M -5 48 L 5 48 L 5 49.5 L -5 49.5 Z M -6 72 L 6 72 L 6 73.5 L -6 73.5 Z M -4 96 L 4 96 L 4 97.5 L -4 97.5 Z";
const SNIPER_CENTER_CHEVRON_PATH = "M 0 -4 L 4 0 L 0 4 L -4 0 Z";

const HIT_FLASH_SECONDS = 0.28;
const SHIELD_FLASH_SECONDS = 0.42;
const INCOMING_ARC_SECONDS = 0.7;

export interface RoyaleReticleOverlayHandle {
  readonly node: UiChild;
  readonly pushFeedback: (event: HitConfirmationEvent) => void;
  readonly clearFeedback: () => void;
}

function worldPinChip(
  textSignal: () => string,
  accent: Color,
  pinColor: number,
  width: number,
  source: string,
): UiNode {
  return Column(
    {
      position: "absolute",
      left: 0,
      top: 0,
      width,
      align: "center",
      gap: 2,
      hit: "ignoreAll",
    },
    [
      Box(
        {
          paddingX: 6,
          paddingY: 2,
          background: "#0b1017e0",
          borderWidth: 1,
          borderColor: accent,
        },
        Text(textSignal, {
          fontSize: 10,
          fontWeight: "bold",
          color: accent,
          tabularNumbers: true,
          textShadow: { color: "#000000cc", x: 0, y: 1 },
          textWrap: "none",
        }),
      ),
      Vector({
        width: 14,
        height: 16,
        color: pinColor,
        shape: { kind: "path", d: WORLD_PIN_PATH },
        source,
      }),
    ],
  );
}

/**
 * Apex-style Dual Reticle & Combat Telemetry Overlay:
 * - Retained `EYE_CROSSHAIR_PATH` (player center reticle) + optic ADS reticle + spread ring + reload arc
 * - Projected 3D `MUZZLE_PIP_PATH` (`Aim.endX/Y/Z`) + cover obstruction `X` (zero sticky retention arc)
 * - 4-tick hitmarkers + shield-shatter confirmation pop
 * - Floating 3D->2D damage numbers + directional incoming-damage crimson arcs
 * - 3D->2D world-space markers for Duos partner, local tactical ping, care package & beacons
 * - Contextual `E` interact prompt shown ONLY when targeting/near an active interactable
 */
export function createReticleOverlay(
  options: RoyaleReticleOverlayOptions,
): RoyaleReticleOverlayHandle {
  const {
    app,
    world,
    tables,
    actor,
    step,
    view,
    sample,
    prompts,
    panels,
    commands,
    cues,
    localPing,
    isDisclosed,
  } = options;
  const { label, touch } = prompts;
  const ui = useUi();

  let hitUntil = 0;
  let hitHeadshot = false;
  let shieldUntil = 0;
  let incomingUntil = 0;
  let incomingAngle = 0;
  const seenOccurrences = new Set<string>();
  const disclosedHits = new Set<string>();
  const pendingShieldBreaks = new Map<
    string,
    { readonly damage: number; readonly occurrence: string }
  >();

  const floatingDamage = new FloatingNumbers<"normal" | "strong" | "shield">({
    max: 32,
    merge: 0.14,
    looks: {
      normal: { color: "#ffffff", fontSize: 18, duration: 0.65, pop: 1.35, rise: 34, priority: 0 },
      shield: { color: "#57e2ff", fontSize: 20, duration: 0.72, pop: 1.45, rise: 38, priority: 1 },
      strong: { color: "#f6c644", fontSize: 24, duration: 0.85, pop: 1.65, rise: 44, priority: 2 },
    },
  });

  function clearFeedback(): void {
    hitUntil = 0;
    hitHeadshot = false;
    shieldUntil = 0;
    incomingUntil = 0;
    seenOccurrences.clear();
    disclosedHits.clear();
    pendingShieldBreaks.clear();
    floatingDamage.clearTimeline();
  }

  function pushFeedback(event: HitConfirmationEvent): void {
    if (seenOccurrences.has(event.occurrence)) return;
    seenOccurrences.add(event.occurrence);
    if (seenOccurrences.size > 64) {
      const oldest = seenOccurrences.values().next().value;
      if (oldest !== undefined) seenOccurrences.delete(oldest);
    }
    const now = ui.time;
    if (event.kind === "shield_break") {
      shieldUntil = now + SHIELD_FLASH_SECONDS;
      cues?.onHitCue?.("shield_break", event.occurrence);
      return;
    }
    hitUntil = now + HIT_FLASH_SECONDS;
    hitHeadshot = event.kind === "headshot";
    cues?.onHitCue?.(event.kind, event.occurrence);
  }

  function currentActorId(): number | undefined {
    const entity = actor();
    if (!entity || !world.isAlive(entity) || !world.has(entity, Member)) return undefined;
    return world.getField(entity, Member, "actor");
  }

  function findActorPos(actorId: number): Vec3 | undefined {
    let found: Vec3 | undefined;
    world.query(Member, Transform3D).each((_e, m, tf) => {
      if (m.actor === actorId) found = { x: tf.x, y: tf.y + 1.15, z: tf.z };
    });
    return found;
  }

  function pushDamageNumber(
    targetActor: number,
    value: number,
    look: "normal" | "strong" | "shield",
    occurrence: string,
    explicitPoint?: Vec3,
  ): void {
    const cam = view();
    if (!cam || !(value > 0)) return;
    const at = explicitPoint ?? findActorPos(targetActor);
    if (!at) return;
    floatingDamage.push3D({
      space: "3d",
      at,
      value,
      look,
      view: { world: "presentation", entity: cam.camera, seat: cam.seat ?? 0 },
      occurrence,
    });
  }

  if (app) {
    onCleanup(
      app.onceEvent(
        HitFeedback,
        (e) => [e.match, e.actor, e.generation, e.sequence, e.target, e.targetLife].join("/"),
        (fb) => {
          const localId = currentActorId();
          if (localId === undefined || fb.actor !== localId) return;
          const hitKey = `${fb.match}/${fb.actor}/${fb.generation}/${fb.sequence}/${fb.target}/${fb.targetLife}`;
          disclosedHits.add(hitKey);
          if (disclosedHits.size > 64) {
            const oldest = disclosedHits.values().next().value;
            if (oldest !== undefined) disclosedHits.delete(oldest);
          }
          const isHead = fb.cue === "headshot" || fb.color === "gold";
          pushFeedback({
            kind: isHead ? "headshot" : "hit",
            damage: fb.damage,
            occurrence: `hit:${hitKey}`,
          });
          const pendingBreak = pendingShieldBreaks.get(hitKey);
          if (pendingBreak || fb.shieldBroken) {
            if (pendingBreak) pendingShieldBreaks.delete(hitKey);
            pushFeedback({
              kind: "shield_break",
              damage: pendingBreak?.damage ?? fb.shield,
              occurrence: pendingBreak?.occurrence ?? `shield:${hitKey}`,
            });
          }
          const explicitAt =
            fb.x !== 0 || fb.y !== 0 || fb.z !== 0 ? { x: fb.x, y: fb.y, z: fb.z } : undefined;
          const look =
            isHead || fb.knocked
              ? "strong"
              : fb.shieldBroken || pendingBreak || fb.surface === "shield"
                ? "shield"
                : "normal";
          pushDamageNumber(fb.target, fb.damage, look, `dmg:${hitKey}`, explicitAt);
        },
      ),
    );
    onCleanup(
      app.onceEvent(
        Damage,
        (e) =>
          [
            e.match,
            e.actor,
            e.life,
            e.generation,
            e.sequence,
            e.victim,
            e.victimLife,
            e.pellet,
          ].join("/"),
        (e) => {
          const localId = currentActorId();
          if (localId === undefined) return;
          if (e.victim === localId && e.actor !== localId) {
            const selfEntity = actor();
            const yaw =
              selfEntity && world.isAlive(selfEntity)
                ? world.has(selfEntity, OperatorView)
                  ? world.getField(selfEntity, OperatorView, "heading")
                  : world.has(selfEntity, Motion)
                    ? world.getField(selfEntity, Motion, "yaw")
                    : 0
                : 0;
            if (e.dirX !== 0 || e.dirZ !== 0) {
              const worldBearing = detAtan2(-e.dirX, e.dirZ);
              incomingAngle = worldBearing + yaw;
              incomingUntil = ui.time + INCOMING_ARC_SECONDS;
            } else if (e.actor > 0) {
              const selfPos =
                selfEntity && world.isAlive(selfEntity) && world.has(selfEntity, Transform3D)
                  ? world.get(selfEntity, Transform3D)
                  : undefined;
              const attackerPos = findActorPos(e.actor);
              if (selfPos && attackerPos) {
                const dx = attackerPos.x - selfPos.x;
                const dz = attackerPos.z - selfPos.z;
                const worldBearing = detAtan2(dx, -dz);
                incomingAngle = worldBearing + yaw;
                incomingUntil = ui.time + INCOMING_ARC_SECONDS;
              }
            }
          }
          if (e.actor !== localId) return;
          const hitKey = `${e.match}/${e.actor}/${e.generation}/${e.sequence}/${e.victim}/${e.victimLife}`;
          for (const lvl of e.levels) {
            cues?.onHitCue?.("evo_up", `evo:${hitKey}:${lvl}`);
          }
          if (!e.shieldBroken) return;
          const occurrence = `shield:${hitKey}`;
          if (isDisclosed) {
            if (isDisclosed(e)) {
              pushFeedback({ kind: "shield_break", damage: e.shield, occurrence });
            }
            return;
          }
          if (disclosedHits.has(hitKey)) {
            pushFeedback({ kind: "shield_break", damage: e.shield, occurrence });
          } else {
            pendingShieldBreaks.set(hitKey, { damage: e.shield, occurrence });
            if (pendingShieldBreaks.size > 64) {
              const oldest = pendingShieldBreaks.keys().next().value;
              if (oldest !== undefined) pendingShieldBreaks.delete(oldest);
            }
          }
        },
      ),
    );
    onCleanup(
      app.onTimelineSeek(() => {
        clearFeedback();
      }),
    );
  }

  // Retained static-path Vector nodes (0 topology rebuilds during play!)
  const eyeCrosshair = overlayVector(
    0xf5ffffff,
    { kind: "path", d: EYE_CROSSHAIR_PATH },
    "eye-crosshair",
  );
  const eyeDot = overlayVector(0xffd4fa38, { kind: "path", d: EYE_DOT_PATH }, "eye-dot");
  const muzzlePip = overlayVector(0x88ffffff, { kind: "path", d: MUZZLE_PIP_PATH }, "muzzle-pip");
  const obstructionMarker = overlayVector(
    0xebff6b4a,
    { kind: "path", d: OBSTRUCTION_X_PATH },
    "muzzle-obstructed",
  );
  const hitMarkerNormal = overlayVector(
    0xffffffff,
    { kind: "path", d: HIT_MARKER_PATH },
    "hit-marker-normal",
  );
  const hitMarkerHeadshot = overlayVector(
    0xffffd04a,
    { kind: "path", d: HIT_MARKER_PATH },
    "hit-marker-headshot",
  );
  const shieldBreakMarker = overlayVector(
    0xff57e2ff,
    { kind: "path", d: SHIELD_SHATTER_PATH, fillRule: "evenodd" },
    "shield-break-marker",
  );
  const incomingDamageArc = overlayVector(
    0xe8ff444e,
    { kind: "path", d: DAMAGE_ARC_PATH },
    "incoming-damage-arc",
  );

  const spreadRadius = signal(14);
  const spreadRing = Vector({
    position: "absolute",
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    color: 0x59e6f6ff,
    shape: () => {
      const r = spreadRadius();
      return {
        kind: "arc",
        cx: 0,
        cy: 0,
        inner: Math.max(4, r - 1.3),
        outer: Math.max(5.5, r),
        start: 0,
        sweep: FULL_TURN,
      };
    },
    source: "spread-ring",
  });

  // Retained ADS Optic Reticles & Sniper Scope Overlay (all pre-built, zero steady-frame rebuilds)
  const ironPost = overlayVector(0xebdce8f4, { kind: "path", d: IRON_POST_PATH }, "ads-iron-post");
  const ironChevron = overlayVector(
    0xffff9d3b,
    { kind: "path", d: IRON_CHEVRON_PATH },
    "ads-iron-chevron",
  );
  const hcogRing = Vector({
    position: "absolute",
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    color: 0x70e8f4ff,
    shape: { kind: "arc", cx: 0, cy: 0, inner: 18.5, outer: 20.5, start: 0, sweep: FULL_TURN },
    source: "ads-1x-ring",
  });
  const hcogDot = overlayVector(0xffff2e3a, { kind: "path", d: HCOG_DOT_PATH }, "ads-1x-dot");
  const bruiserHousing = overlayVector(
    0x88d8e8f8,
    { kind: "path", d: BRUISER_HOUSING_PATH },
    "ads-2x-housing",
  );
  const bruiserReticle = overlayVector(
    0xffff4438,
    { kind: "path", d: BRUISER_RETICLE_PATH },
    "ads-2x-reticle",
  );
  const rangerBrackets = overlayVector(
    0x78d8e8f8,
    { kind: "path", d: RANGER_BRACKETS_PATH },
    "ads-3x-brackets",
  );
  const rangerChevron = overlayVector(
    0xffff3830,
    { kind: "path", d: RANGER_CHEVRON_PATH },
    "ads-3x-chevron",
  );
  const rangerBdc = overlayVector(0xe8ff503c, { kind: "path", d: RANGER_BDC_PATH }, "ads-3x-bdc");

  // Full 4x-8x Sniper Scope Overlay
  const scopeRadius = signal(220);
  const scopeMask = Vector({
    position: "absolute",
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    color: 0xeb04070c,
    shape: () => {
      const r = scopeRadius();
      return { kind: "arc", cx: 0, cy: 0, inner: r, outer: 2400, start: 0, sweep: FULL_TURN };
    },
    source: "ads-scope-mask",
  });
  const scopeBezel = Vector({
    position: "absolute",
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    color: 0xd09ab0c4,
    shape: () => {
      const r = scopeRadius();
      return { kind: "arc", cx: 0, cy: 0, inner: r, outer: r + 3, start: 0, sweep: FULL_TURN };
    },
    source: "ads-scope-bezel",
  });
  const scopeCrosshairs = overlayVector(
    0xdceef6ff,
    { kind: "path", d: SNIPER_CROSSHAIR_PATH },
    "ads-scope-crosshairs",
  );
  const scopeCenterPip = overlayVector(
    0xffff3636,
    { kind: "path", d: SNIPER_CENTER_CHEVRON_PATH },
    "ads-scope-center",
  );
  const scopeRangeText = signal("-- m");
  const scopeZoomText = signal("4×");
  const scopeTelemetryHud = Row(
    {
      position: "absolute",
      left: 0,
      top: 0,
      width: 196,
      gap: 8,
      align: "center",
      justify: "center",
      hit: "ignoreAll",
    },
    [
      Box(
        {
          width: 64,
          paddingY: 2,
          align: "center",
          background: "#080d14d0",
          borderWidth: 1,
          borderColor: "#57e2ff55",
        },
        Text(scopeRangeText, {
          width: 60,
          textAlign: "center",
          fontSize: 10,
          fontWeight: "bold",
          tabularNumbers: true,
          color: ice,
          textWrap: "none",
        }),
      ),
      Box(
        {
          width: 34,
          paddingY: 2,
          align: "center",
          background: "#080d14d0",
          borderWidth: 1,
          borderColor: "#f6c64466",
        },
        Text(scopeZoomText, {
          width: 30,
          textAlign: "center",
          fontSize: 10,
          fontWeight: "bold",
          tabularNumbers: true,
          color: gold,
          textWrap: "none",
        }),
      ),
      Box(
        {
          width: 78,
          paddingY: 2,
          align: "center",
          background: "#080d14c0",
          borderWidth: 1,
          borderColor: "#ffffff28",
        },
        Text(() => label("SHIFT · ZOOM", "Shift · 变倍"), {
          width: 74,
          textAlign: "center",
          fontSize: 8,
          fontWeight: "bold",
          color: textMuted,
          textWrap: "none",
        }),
      ),
    ],
  );

  const reloadSweep = signal(0);
  const reloadArc = Vector({
    position: "absolute",
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    color: 0xebd4fa38,
    shape: {
      kind: "arc",
      cx: 0,
      cy: 0,
      inner: 14,
      outer: 17,
      start: TOP_ANGLE,
      sweep: reloadSweep,
    },
    source: "reload-arc",
  });

  // 3D->2D world marker slots (1 partner, 1 local ping, up to 2 care-package/beacon markers)
  const partnerDistText = signal("");
  const partnerMarker = worldPinChip(partnerDistText, ice, 0xff57e2ff, 80, "partner-world-pin");

  const pingDistText = signal("");
  const pingMarker = worldPinChip(pingDistText, gold, 0xfff6c644, 96, "ping-world-pin");

  const beaconMarkers = [0, 1].map((idx) => {
    const labelSig = signal("");
    const node = worldPinChip(labelSig, lime, 0xffd4fa38, 88, `beacon-world-pin-${idx}`);
    return { node, labelSig, tf: createPlacedTransform() };
  });

  let vignetteNode: UiNode | undefined;
  const vignette = Box(
    {
      position: "absolute",
      inset: 0,
      hit: "ignoreAll",
      opacity: 0,
      opacityMode: "cascade",
      ref: (n) => {
        vignetteNode = n;
      },
    },
    [
      Box({
        position: "absolute",
        left: 0,
        right: 0,
        top: 0,
        height: "18%",
        background: {
          kind: "linear",
          angle: 180,
          stops: [
            { at: 0, color: "#02060bd8" },
            { at: 1, color: "#02060b00" },
          ],
        },
      }),
      Box({
        position: "absolute",
        left: 0,
        right: 0,
        bottom: 0,
        height: "18%",
        background: {
          kind: "linear",
          angle: 0,
          stops: [
            { at: 0, color: "#02060bd8" },
            { at: 1, color: "#02060b00" },
          ],
        },
      }),
      Box({
        position: "absolute",
        left: 0,
        top: 0,
        bottom: 0,
        width: "14%",
        background: {
          kind: "linear",
          angle: 90,
          stops: [
            { at: 0, color: "#02060bd8" },
            { at: 1, color: "#02060b00" },
          ],
        },
      }),
      Box({
        position: "absolute",
        right: 0,
        top: 0,
        bottom: 0,
        width: "14%",
        background: {
          kind: "linear",
          angle: 270,
          stops: [
            { at: 0, color: "#02060bd8" },
            { at: 1, color: "#02060b00" },
          ],
        },
      }),
    ],
  );

  const opticState = pollStore(() => {
    const entity = actor();
    if (!entity || !world.isAlive(entity) || !world.has(entity, Aim)) {
      return { ads: false, zoom: 1, opticId: "none", minZoom: 1, maxZoom: 1, hasWeapon: false };
    }
    const aim = world.get(entity, Aim);
    let opticId = "none";
    let minZoom = 1;
    let maxZoom = 1;
    let hasWeapon = false;
    if (world.has(entity, Inventory)) {
      const kit = world.get(entity, Inventory);
      const gunId =
        kit.active === "primary" ? kit.guns[0]! : kit.active === "secondary" ? kit.guns[1]! : 0;
      if (gunId && world.has(gunId, Weapon)) {
        hasWeapon = true;
        opticId = world.getField(gunId, Weapon, "optic");
        if (opticId !== "none") {
          const row = tables.tryGet(attachments, opticId);
          if (row) {
            minZoom = row.minZoom;
            maxZoom = row.maxZoom;
          }
        }
      }
    }
    return {
      ads: aim.ads,
      zoom: aim.zoom,
      opticId,
      minZoom,
      maxZoom,
      hasWeapon,
    };
  });

  // Contextual [E] interactable prompt (ONLY visible when an interactable is actually within 2 m)
  const nearbyInteract = pollStore(() => {
    const entity = actor();
    if (
      panels.panel() !== "play" ||
      !entity ||
      !world.isAlive(entity) ||
      !world.has(entity, Transform3D) ||
      !world.has(entity, Life) ||
      world.getField(entity, Life, "phase") !== "alive"
    ) {
      return { active: false, title: "", tag: "", accent: textPrimary as Color };
    }
    const origin = world.get(entity, Transform3D);
    let bestDistSq = 4.0001;
    let bestTitle = "";
    let bestTag = "";
    let bestAccent: Color = textPrimary;

    world.query(RecoveryRight, Transform3D).each((_id, right, pos) => {
      if (right.state !== "available") return;
      const dx = pos.x - origin.x;
      const dy = pos.y - origin.y;
      const dz = pos.z - origin.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestTitle = label("DEATH BOX", "战利品箱");
        bestTag = label("LOOT", "搜刮");
        bestAccent = gold;
      }
    });

    world.query(Source, Transform3D).each((_id, src, pos) => {
      if (src.state !== "sealed") return;
      const dx = pos.x - origin.x;
      const dy = pos.y - origin.y;
      const dz = pos.z - origin.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestTitle = label("SUPPLY BIN", "补给箱");
        bestTag = label("OPEN", "开启");
        bestAccent = ice;
      }
    });

    world.query(Pickup).each((id, pickup) => {
      if (pickup.item === "none" || pickup.quantity <= 0) return;
      const anchor = pickup.source || id;
      if (!world.has(anchor, Transform3D)) return;
      if (world.has(anchor, Source) && world.getField(anchor, Source, "state") !== "open") return;
      const pos = world.get(anchor, Transform3D);
      const dx = pos.x - origin.x;
      const dy = pos.y - origin.y;
      const dz = pos.z - origin.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        const tier = itemTier(tables, pickup.item);
        bestTitle =
          pickup.quantity > 1
            ? `${itemLabel(tables, pickup.item, prompts)} ×${pickup.quantity}`
            : itemLabel(tables, pickup.item, prompts);
        bestTag = label("TAKE", "拾取");
        bestAccent = tierColor(tier.level, tier.isEvo);
      }
    });

    return bestTitle
      ? { active: true, title: bestTitle, tag: bestTag, accent: bestAccent }
      : { active: false, title: "", tag: "", accent: textPrimary as Color };
  });

  const eyeTf = createPlacedTransform();
  const dotTf = createPlacedTransform();
  const ironPostTf = createPlacedTransform();
  const ironChevronTf = createPlacedTransform();
  const hcogRingTf = createPlacedTransform();
  const hcogDotTf = createPlacedTransform();
  const bruiserHostTf = createPlacedTransform();
  const bruiserRetTf = createPlacedTransform();
  const rangerBrkTf = createPlacedTransform();
  const rangerChvTf = createPlacedTransform();
  const rangerBdcTf = createPlacedTransform();
  const scopeMaskTf = createPlacedTransform();
  const scopeBezelTf = createPlacedTransform();
  const scopeCrossTf = createPlacedTransform();
  const scopePipTf = createPlacedTransform();
  const scopeHudTf = createPlacedTransform();
  const muzzleTf = createPlacedTransform();
  const obsTf = createPlacedTransform();
  const spreadTf = createPlacedTransform();
  const reloadTf = createPlacedTransform();
  const hitNormTf = createPlacedTransform();
  const hitHeadTf = createPlacedTransform();
  const shieldTf = createPlacedTransform();
  const dmgArcTf = createPlacedTransform();
  const vigTf = createPlacedTransform();
  const partnerTf = createPlacedTransform();
  const pingTf = createPlacedTransform();
  let lastSpreadR = 14;
  let lastReloadSweep = 0;
  let lastScopeR = 220;
  let lastScopeZoomStr = "4×";
  let lastScopeRangeStr = "-- m";
  let scopeHudFrame = 0;

  onCleanup(
    ui.onPlace(() => {
      scopeHudFrame++;
      const vp = ui.viewport.peek();
      const scale = vp.scale > 0 ? vp.scale : 1;
      const blocking = panels.panel.peek() !== "play";
      const entity = actor();
      const aim =
        entity && world.isAlive(entity) && world.has(entity, Aim)
          ? world.get(entity, Aim)
          : undefined;
      const curSample = blocking ? undefined : sample();

      let curOpticId = "none";
      let curHasWeapon = false;
      if (entity && world.isAlive(entity) && world.has(entity, Inventory)) {
        const kit = world.get(entity, Inventory);
        const gunId =
          kit.active === "primary" ? kit.guns[0]! : kit.active === "secondary" ? kit.guns[1]! : 0;
        if (gunId && world.has(gunId, Weapon)) {
          curHasWeapon = true;
          curOpticId = world.getField(gunId, Weapon, "optic");
        }
      }

      const blend = !blocking && aim ? aim.blend : 0;
      const adsActive = curHasWeapon && blend > 0.25;
      const adsAlpha = adsActive ? Math.max(0, Math.min(1, (blend - 0.25) / 0.25)) : 0;
      const hipAlpha = curHasWeapon ? Math.max(0, Math.min(1, 1 - (blend - 0.15) / 0.3)) : 1;

      if (vignetteNode) {
        const vigOpacity =
          curOpticId === "optic-4x-8x" && adsActive
            ? 0
            : blend > 0.01
              ? Math.min(0.68, blend * 0.68)
              : 0;
        setConcealed(vignetteNode, vigOpacity <= 0.005);
        if (vigOpacity > 0.005) {
          placeTransform(vignetteNode, vigTf, 0, 0, 0, 1, vigOpacity);
        }
      }

      if (curSample?.raw && hipAlpha > 0.02) {
        const rx = curSample.raw.x / scale;
        const ry = curSample.raw.y / scale;
        setConcealed(eyeCrosshair, false);
        setConcealed(eyeDot, false);
        placeTransform(eyeCrosshair, eyeTf, rx, ry, 0, 1, hipAlpha);
        placeTransform(eyeDot, dotTf, rx, ry, 0, 1, hipAlpha);
      } else {
        setConcealed(eyeCrosshair, true);
        setConcealed(eyeDot, true);
      }

      const cam = view();
      let mx: number | undefined;
      let my: number | undefined;
      const worldEnd =
        curSample?.muzzleEnd ??
        (aim && (aim.endX !== 0 || aim.endY !== 0 || aim.endZ !== 0)
          ? { x: aim.endX, y: aim.endY, z: aim.endZ }
          : undefined);
      if (!blocking && cam && worldEnd) {
        const proj = project3D(cam, worldEnd);
        if (proj.kind === "visible") {
          mx = proj.x / scale;
          my = proj.y / scale;
        }
      }

      const obstructed = Boolean(curSample?.obstructed);
      if (mx !== undefined && my !== undefined) {
        setConcealed(muzzlePip, obstructed);
        setConcealed(obstructionMarker, !obstructed);
        setConcealed(spreadRing, adsActive && curOpticId === "optic-4x-8x");
        if (obstructed) {
          placeTransform(obstructionMarker, obsTf, mx, my, 0, 1, 0.92);
        } else {
          placeTransform(muzzlePip, muzzleTf, mx, my, 0, 1, 0.55);
        }
        placeTransform(spreadRing, spreadTf, mx, my, 0, 1, adsActive ? 0.35 : 0.75);
        const nextR = Math.max(6, Math.min(48, 6 + (curSample?.spread ?? 2) * 4.5));
        if (Math.abs(nextR - lastSpreadR) > 0.15) {
          lastSpreadR = nextR;
          spreadRadius.set(nextR);
        }
      } else {
        setConcealed(muzzlePip, true);
        setConcealed(obstructionMarker, true);
        setConcealed(spreadRing, true);
      }

      const cx = curSample?.raw ? curSample.raw.x / scale : vp.width / 2;
      const cy = curSample?.raw ? curSample.raw.y / scale : vp.height / 2;
      const hx = mx ?? cx;
      const hy = my ?? cy;

      // Distinct ADS Optic Reticle Switching (Iron / 1x / 2x / 3x / 4x-8x Scope)
      const showIron = adsActive && curOpticId === "none";
      const show1x = adsActive && curOpticId === "optic-1x";
      const show2x = adsActive && curOpticId === "optic-2x";
      const show3x = adsActive && curOpticId === "optic-3x";
      const showScope = adsActive && curOpticId === "optic-4x-8x";

      setConcealed(ironPost, !showIron);
      setConcealed(ironChevron, !showIron);
      if (showIron) {
        placeTransform(ironPost, ironPostTf, cx, cy, 0, 1, adsAlpha);
        placeTransform(ironChevron, ironChevronTf, cx, cy, 0, 1, adsAlpha);
      }

      setConcealed(hcogRing, !show1x);
      setConcealed(hcogDot, !show1x);
      if (show1x) {
        placeTransform(hcogRing, hcogRingTf, cx, cy, 0, 1, adsAlpha);
        placeTransform(hcogDot, hcogDotTf, cx, cy, 0, 1, adsAlpha);
      }

      setConcealed(bruiserHousing, !show2x);
      setConcealed(bruiserReticle, !show2x);
      if (show2x) {
        placeTransform(bruiserHousing, bruiserHostTf, cx, cy, 0, 1, adsAlpha);
        placeTransform(bruiserReticle, bruiserRetTf, cx, cy, 0, 1, adsAlpha);
      }

      setConcealed(rangerBrackets, !show3x);
      setConcealed(rangerChevron, !show3x);
      setConcealed(rangerBdc, !show3x);
      if (show3x) {
        placeTransform(rangerBrackets, rangerBrkTf, cx, cy, 0, 1, adsAlpha);
        placeTransform(rangerChevron, rangerChvTf, cx, cy, 0, 1, adsAlpha);
        placeTransform(rangerBdc, rangerBdcTf, cx, cy, 0, 1, adsAlpha);
      }

      setConcealed(scopeMask, !showScope);
      setConcealed(scopeBezel, !showScope);
      setConcealed(scopeCrosshairs, !showScope);
      setConcealed(scopeCenterPip, !showScope);
      setConcealed(scopeTelemetryHud, !showScope);
      if (showScope) {
        const nextScopeR = Math.max(140, Math.min(250, Math.min(vp.width, vp.height) * 0.34));
        if (Math.abs(nextScopeR - lastScopeR) > 1) {
          lastScopeR = nextScopeR;
          scopeRadius.set(nextScopeR);
        }
        placeTransform(scopeMask, scopeMaskTf, cx, cy, 0, 1, adsAlpha);
        placeTransform(scopeBezel, scopeBezelTf, cx, cy, 0, 1, adsAlpha);
        placeTransform(scopeCrosshairs, scopeCrossTf, cx, cy, 0, 1, adsAlpha);
        placeTransform(scopeCenterPip, scopePipTf, cx, cy, 0, 1, adsAlpha);
        placeTransform(
          scopeTelemetryHud,
          scopeHudTf,
          cx - 98,
          cy + nextScopeR * 0.62,
          0,
          1,
          adsAlpha,
        );
        const zStr = `${aim?.zoom ?? 4}×`;
        if (zStr !== lastScopeZoomStr) {
          lastScopeZoomStr = zStr;
          scopeZoomText.set(zStr);
        }
        if (scopeHudFrame % 6 === 0) {
          const selfPos =
            entity && world.isAlive(entity) && world.has(entity, Transform3D)
              ? world.get(entity, Transform3D)
              : undefined;
          const rStr =
            selfPos && worldEnd
              ? `${Math.round(detHypot(detHypot(worldEnd.x - selfPos.x, worldEnd.z - selfPos.z), worldEnd.y - selfPos.y))} m`
              : "-- m";
          if (rStr !== lastScopeRangeStr) {
            lastScopeRangeStr = rStr;
            scopeRangeText.set(rStr);
          }
        }
      }

      // Reload progress arc around player center reticle
      const action =
        entity && world.isAlive(entity) && world.has(entity, Action)
          ? world.get(entity, Action)
          : undefined;
      if (!blocking && action?.kind === "reloading" && action.completeAt > action.start) {
        const frac = Math.max(
          0,
          Math.min(1, (step() - action.start) / Math.max(1, action.completeAt - action.start)),
        );
        const nextSweep = frac * FULL_TURN;
        setConcealed(reloadArc, false);
        placeTransform(reloadArc, reloadTf, cx, cy, 0, 1);
        if (Math.abs(nextSweep - lastReloadSweep) > 0.02) {
          lastReloadSweep = nextSweep;
          reloadSweep.set(nextSweep);
        }
      } else {
        setConcealed(reloadArc, true);
        if (lastReloadSweep !== 0) {
          lastReloadSweep = 0;
          reloadSweep.set(0);
        }
      }

      const now = ui.time;
      const hitRemaining = hitUntil - now;
      if (!blocking && hitRemaining > 0) {
        const t = Math.min(1, hitRemaining / HIT_FLASH_SECONDS);
        const popScale = hitHeadshot ? 1 + 0.42 * t : 1 + 0.22 * t;
        setConcealed(hitMarkerHeadshot, !hitHeadshot);
        setConcealed(hitMarkerNormal, hitHeadshot);
        if (hitHeadshot) {
          placeTransform(hitMarkerHeadshot, hitHeadTf, hx, hy, 0, popScale, t);
        } else {
          placeTransform(hitMarkerNormal, hitNormTf, hx, hy, 0, popScale, t);
        }
      } else {
        setConcealed(hitMarkerNormal, true);
        setConcealed(hitMarkerHeadshot, true);
      }

      const shieldRemaining = shieldUntil - now;
      if (!blocking && shieldRemaining > 0) {
        const t = Math.min(1, shieldRemaining / SHIELD_FLASH_SECONDS);
        setConcealed(shieldBreakMarker, false);
        placeTransform(shieldBreakMarker, shieldTf, hx, hy, 0, 1 + 0.5 * (1 - t), t);
      } else {
        setConcealed(shieldBreakMarker, true);
      }

      const arcRemaining = incomingUntil - now;
      if (!blocking && arcRemaining > 0) {
        const t = Math.min(1, arcRemaining / INCOMING_ARC_SECONDS);
        setConcealed(incomingDamageArc, false);
        placeTransform(incomingDamageArc, dmgArcTf, cx, cy, incomingAngle, 1, t);
      } else {
        setConcealed(incomingDamageArc, true);
      }

      // 3D->2D world markers (only active in play mode with valid 3D view)
      const selfPos =
        entity && world.isAlive(entity) && world.has(entity, Transform3D)
          ? world.get(entity, Transform3D)
          : undefined;
      const selfSquad =
        entity && world.isAlive(entity) && world.has(entity, Member)
          ? world.getField(entity, Member, "squad")
          : 0;

      // Duos partner world chevron
      let partnerShown = false;
      if (!blocking && cam && selfPos && selfSquad) {
        world.query(Member, Life, Transform3D).each((cand, m, life, tf) => {
          if (
            partnerShown ||
            cand === entity ||
            m.squad !== selfSquad ||
            life.phase === "eliminated"
          )
            return;
          const proj = project3D(cam, { x: tf.x, y: tf.y + 1.9, z: tf.z });
          if (proj.kind !== "visible") return;
          const dist = Math.round(
            detHypot(detHypot(tf.x - selfPos.x, tf.z - selfPos.z), tf.y - selfPos.y),
          );
          partnerDistText.set(
            life.phase === "downed"
              ? `${label("DOWNED", "倒地")} ${dist}m`
              : `${label("MATE", "队友")} ${dist}m`,
          );
          setConcealed(partnerMarker, false);
          placeTransform(partnerMarker, partnerTf, proj.x / scale - 40, proj.y / scale - 34);
          partnerShown = true;
        });
      }
      if (!partnerShown) setConcealed(partnerMarker, true);

      // Local tactical ping marker
      const ping = !blocking ? localPing?.() : undefined;
      if (ping && cam && selfPos) {
        const proj = project3D(cam, { x: ping.x, y: ping.y + 0.8, z: ping.z });
        if (proj.kind === "visible") {
          const dist = Math.round(
            detHypot(detHypot(ping.x - selfPos.x, ping.z - selfPos.z), ping.y - selfPos.y),
          );
          pingDistText.set(`${ping.label || label("PING", "标点")} · ${dist}m`);
          setConcealed(pingMarker, false);
          placeTransform(pingMarker, pingTf, proj.x / scale - 48, proj.y / scale - 36);
        } else {
          setConcealed(pingMarker, true);
        }
      } else {
        setConcealed(pingMarker, true);
      }

      // Care package & Recovery beacon markers (up to 2 nearest within 160m)
      let beaconSlot = 0;
      if (!blocking && cam && selfPos) {
        world.query(Source, Transform3D).each((_e, src, tf) => {
          if (beaconSlot >= beaconMarkers.length || src.kind !== "package" || src.state === "open")
            return;
          const dist = detHypot(tf.x - selfPos.x, tf.z - selfPos.z);
          if (dist > 160) return;
          const proj = project3D(cam, { x: tf.x, y: tf.y + 2.5, z: tf.z });
          if (proj.kind !== "visible") return;
          const slot = beaconMarkers[beaconSlot++]!;
          slot.labelSig.set(`${label("DROP", "空投")} ${Math.round(dist)}m`);
          setConcealed(slot.node, false);
          placeTransform(slot.node, slot.tf, proj.x / scale - 44, proj.y / scale - 34);
        });
        world.query(RecoveryRight, Transform3D).each((_e, right, tf) => {
          if (
            beaconSlot >= beaconMarkers.length ||
            right.state !== "available" ||
            right.squad !== selfSquad
          )
            return;
          const dist = detHypot(tf.x - selfPos.x, tf.z - selfPos.z);
          if (dist > 160) return;
          const proj = project3D(cam, { x: tf.x, y: tf.y + 1.4, z: tf.z });
          if (proj.kind !== "visible") return;
          const slot = beaconMarkers[beaconSlot++]!;
          slot.labelSig.set(`${label("BANNER", "信标")} ${Math.round(dist)}m`);
          setConcealed(slot.node, false);
          placeTransform(slot.node, slot.tf, proj.x / scale - 44, proj.y / scale - 34);
        });
      }
      for (let i = beaconSlot; i < beaconMarkers.length; i++) {
        setConcealed(beaconMarkers[i]!.node, true);
      }
    }),
  );

  // ADS Zoom badge & optional variable optic toggle (`4×` <-> `8×`) using chamfered glass
  const adsBadge = Show(
    () => panels.panel() === "play" && opticState.hasWeapon,
    () =>
      Row(
        {
          position: "absolute",
          right: () => ui.viewport().safeArea.right + 14,
          bottom: () =>
            ui.viewport().safeArea.bottom +
            (touch() ? Math.ceil(164 / Math.max(0.5, ui.viewport().scale)) + 84 : 114),
          gap: 6,
          align: "center",
        },
        [
          Box(
            {
              width: 94,
              height: 26,
              paddingX: 10,
              align: "center",
              justify: "center",
              hit: "ignoreAll",
            },
            [
              Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: 0xdc0c121b,
                shape: { kind: "path", d: slantedPlatePath(94, 26, 7) },
                source: "ads-badge-bg",
              }),
              Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: () => (opticState.ads ? 0xc0d4fa38 : 0x28ffffff),
                strokeWidth: 1,
                shape: { kind: "path", d: slantedPlatePath(94, 26, 7) },
                source: "ads-badge-bevel",
              }),
              Row({ gap: 6, align: "center" }, [
                Text(() => (opticState.ads ? label("ADS", "开镜") : label("OPTIC", "瞄具")), {
                  fontSize: 9,
                  fontWeight: "bold",
                  color: () => (opticState.ads ? lime : textMuted),
                  textWrap: "none",
                }),
                Text(() => formatZoomBadge(opticState.opticId, opticState.zoom, prompts), {
                  fontSize: 12,
                  fontWeight: "bold",
                  tabularNumbers: true,
                  color: () => (opticState.ads ? gold : textPrimary),
                  textWrap: "none",
                }),
              ]),
            ],
          ),
          Show(
            () => opticState.minZoom < opticState.maxZoom,
            () =>
              Box(
                {
                  role: "button",
                  focusable: false,
                  label: () => label("Toggle Optic Zoom", "切换变倍倍率"),
                  width: 68,
                  height: () => (touch() ? 40 : 26),
                  align: "center",
                  justify: "center",
                  hoverStyle: { scale: 1.04 },
                  onPress: () => {
                    const next =
                      opticState.zoom === opticState.maxZoom
                        ? opticState.minZoom
                        : opticState.maxZoom;
                    commands?.setAdsZoom?.(next);
                  },
                },
                [
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0xe20e1622,
                    shape: { kind: "path", d: slantedPlatePath(68, 26, 6) },
                    source: "ads-toggle-bg",
                  }),
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0x6057e2ff,
                    strokeWidth: 1,
                    shape: { kind: "path", d: slantedPlatePath(68, 26, 6) },
                    source: "ads-toggle-bevel",
                  }),
                  Text(() => `${opticState.minZoom}×↔${opticState.maxZoom}×`, {
                    fontSize: 10,
                    fontWeight: "bold",
                    color: ice,
                    tabularNumbers: true,
                    textWrap: "none",
                  }),
                ],
              ),
          ),
        ],
      ),
  );

  // Contextual [E] interactable pickup / container prompt (only when near an actual interactable)
  const contextualInteractPrompt = Show(
    () => nearbyInteract.active,
    () =>
      Row(
        {
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 146,
          justify: "center",
          align: "center",
          hit: "ignoreAll",
          enter: { y: 6, opacity: 0, transition: { duration: 0.12, ease: "cubicOut" } },
          exit: { opacity: 0, transition: { duration: 0.08, ease: "quadOut" } },
        },
        Box(
          {
            width: 244,
            height: 32,
            paddingX: 12,
            align: "center",
            justify: "center",
          },
          [
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: 0xe40c121b,
              shape: { kind: "path", d: chamferFramePath(244, 32, 8) },
              source: "interact-prompt-bg",
            }),
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: 0x34ffffff,
              strokeWidth: 1,
              shape: { kind: "path", d: chamferFramePath(244, 32, 8) },
              source: "interact-prompt-bevel",
            }),
            Row({ gap: 8, align: "center" }, [
              Box(
                {
                  width: 18,
                  height: 18,
                  align: "center",
                  justify: "center",
                  background: "#16202de8",
                  borderWidth: 1,
                  borderColor: "#ffffff44",
                },
                Text("E", {
                  fontSize: 10,
                  fontWeight: "bold",
                  color: lime,
                  textWrap: "none",
                }),
              ),
              Text(() => nearbyInteract.tag, {
                fontSize: 9,
                fontWeight: "bold",
                color: textMuted,
                letterSpacing: 0.7,
                textWrap: "none",
              }),
              Text(() => nearbyInteract.title, {
                fontSize: 11,
                fontWeight: "bold",
                color: () => nearbyInteract.accent,
                textWrap: "none",
              }),
            ]),
          ],
        ),
      ),
  );

  const node = Box(
    {
      position: "absolute",
      inset: 0,
      hit: "ignoreSelf",
    },
    [
      vignette,
      scopeMask,
      scopeBezel,
      FloatingNumberLayer(floatingDamage, { view: () => view() }),
      partnerMarker,
      pingMarker,
      ...beaconMarkers.map((b) => b.node),
      incomingDamageArc,
      spreadRing,
      reloadArc,
      muzzlePip,
      obstructionMarker,
      eyeCrosshair,
      eyeDot,
      ironPost,
      ironChevron,
      hcogRing,
      hcogDot,
      bruiserHousing,
      bruiserReticle,
      rangerBrackets,
      rangerChevron,
      rangerBdc,
      scopeCrosshairs,
      scopeCenterPip,
      scopeTelemetryHud,
      hitMarkerNormal,
      hitMarkerHeadshot,
      shieldBreakMarker,
      adsBadge,
      contextualInteractPrompt,
    ],
  );

  return { node, pushFeedback, clearFeedback };
}
