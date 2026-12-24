import { attachments } from "@project/tables";
import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import type { Vec2, Vec3 } from "@takten/math";
import { project3D, type View3D } from "@takten/render";
import type { TablesApi } from "@takten/tables";
import {
  Box,
  Row,
  Show,
  Text,
  Vector,
  onCleanup,
  pollStore,
  signal,
  useUi,
  type UiChild,
  type UiNode,
} from "@takten/ui";
import type { AimSolution } from "../aim";
import { Aim, retention } from "../control";
import { Damage } from "../events";
import { HitFeedback } from "../firefight";
import { Inventory, Weapon } from "../items";
import { Member } from "../match";
import {
  FULL_TURN,
  TOP_ANGLE,
  cardBg,
  createPlacedTransform,
  gold,
  ice,
  lime,
  overlayVector,
  placeTransform,
  setConcealed,
  strongBorder,
  subtleBorder,
  textPrimary,
  type PanelController,
  type Prompts,
  type RoyaleCueHooks,
  type RoyaleUiCommands,
} from "./shared";

export interface AimOverlaySample {
  /** Raw logical pointer coordinates in canvas pixels (never pulled by sticky aim). */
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
  /**
   * Optional visibility gate for `Damage`-derived shield-break / Evo-up feedback.
   * When omitted, `Damage` shield breaks are gated on receiving a matching disclosed `HitFeedback`
   * event so blind shots on concealed enemies never leak shield-break cues.
   */
  readonly isDisclosed?: (event: ReturnType<typeof Damage.factory>) => boolean;
}

/**
 * Converts an `AimSolution` from `aim.ts` into an `AimOverlaySample` with cover obstruction
 * detection along `solution.direction`. Range clamping, lateral recoil offset, and directional
 * stick aiming never trigger a false obstruction marker.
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

/** Computes quadratic sticky-aim retention weight in `[0, 1]` matching `sticky.ts`. */
export function stickyRetentionWeight(
  target: number,
  life: number,
  contactStep: number,
  step: number,
): number {
  if (target === 0 || life === 0) return 0;
  const elapsed = step - contactStep;
  if (elapsed < 0 || elapsed >= retention.steps) return 0;
  const decay = 1 - elapsed / retention.steps;
  return decay * decay;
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

const HIT_FLASH_SECONDS = 0.28;
const SHIELD_FLASH_SECONDS = 0.42;

export interface RoyaleReticleOverlayHandle {
  readonly node: UiChild;
  /** Manually trigger hit / headshot / shield-break confirmation (also wired automatically to `app`). */
  readonly pushFeedback: (event: HitConfirmationEvent) => void;
  /** Clears transient hit/shield confirmation state (e.g. on timeline seek or match reset). */
  readonly clearFeedback: () => void;
}

/**
 * Task 7.3 HUD overlay: retained `#11` `Vector` eye crosshair, faded 3D muzzle impact reticle,
 * cover obstruction indicator, sticky-aim highlight arc, spread ring, ADS vignette + zoom badge
 * (`IRON` / `1×` / `2×` / `3×` / `4×` / `8×`), and hit / headshot / shield-break confirmation.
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
    isDisclosed,
  } = options;
  const { label, touch } = prompts;
  const ui = useUi();

  // Transient hit confirmation state (mutated only on discrete events, rendered in `ui.onPlace`).
  let hitUntil = 0;
  let hitHeadshot = false;
  let shieldUntil = 0;
  const seenOccurrences = new Set<string>();
  const disclosedHits = new Set<string>();
  const pendingShieldBreaks = new Map<
    string,
    { readonly damage: number; readonly occurrence: string }
  >();

  function clearFeedback(): void {
    hitUntil = 0;
    hitHeadshot = false;
    shieldUntil = 0;
    seenOccurrences.clear();
    disclosedHits.clear();
    pendingShieldBreaks.clear();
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

  // Dynamic event subscriptions: always resolve `actor()` at delivery time so lobby mounting
  // (`actor() === 0`) and cross-match entity replacements keep receiving confirmed feedback.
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
          pushFeedback({
            kind: fb.cue === "headshot" || fb.color === "gold" ? "headshot" : "hit",
            damage: fb.damage,
            occurrence: `hit:${hitKey}`,
          });
          const pendingBreak = pendingShieldBreaks.get(hitKey);
          if (pendingBreak) {
            pendingShieldBreaks.delete(hitKey);
            pushFeedback({
              kind: "shield_break",
              damage: pendingBreak.damage,
              occurrence: pendingBreak.occurrence,
            });
          }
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
          if (localId === undefined || e.actor !== localId) return;
          const hitKey = `${e.match}/${e.actor}/${e.generation}/${e.sequence}/${e.victim}/${e.victimLife}`;
          // Evo progression is owned by the shooter's own shield (always known to the shooter).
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
  const muzzlePip = overlayVector(0x73ffffff, { kind: "path", d: MUZZLE_PIP_PATH }, "muzzle-pip");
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
    0xffffd23c,
    { kind: "path", d: HIT_MARKER_PATH },
    "hit-marker-headshot",
  );
  const shieldBreakMarker = overlayVector(
    0xff63e6ff,
    { kind: "path", d: SHIELD_SHATTER_PATH, fillRule: "evenodd" },
    "shield-break-marker",
  );

  // Analytic Vector arcs for spread & sticky retention (zero geometry rebuilds when updated!)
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

  const stickySweep = signal(0);
  const stickyColor = signal(0xb363e6ff);
  const stickyRing = Vector({
    position: "absolute",
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    color: stickyColor,
    shape: {
      kind: "arc",
      cx: 0,
      cy: 0,
      inner: 11,
      outer: 13.5,
      start: TOP_ANGLE,
      sweep: stickySweep,
    },
    source: "sticky-ring",
  });

  // ADS edge vignette wrapper (opacity updated in `ui.onPlace` — zero signal spam!)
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
            { at: 0, color: "#020814d8" },
            { at: 1, color: "#02081400" },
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
            { at: 0, color: "#020814d8" },
            { at: 1, color: "#02081400" },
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
            { at: 0, color: "#020814d8" },
            { at: 1, color: "#02081400" },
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
            { at: 0, color: "#020814d8" },
            { at: 1, color: "#02081400" },
          ],
        },
      }),
    ],
  );

  // Discrete ADS / optic metadata for badge (changes only when weapon/optic/zoom/ads state changes)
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

  const eyeTf = createPlacedTransform();
  const dotTf = createPlacedTransform();
  const muzzleTf = createPlacedTransform();
  const obsTf = createPlacedTransform();
  const spreadTf = createPlacedTransform();
  const stickyTf = createPlacedTransform();
  const hitNormTf = createPlacedTransform();
  const hitHeadTf = createPlacedTransform();
  const shieldTf = createPlacedTransform();
  const vigTf = createPlacedTransform();
  let lastSpreadR = 14;
  let lastStickySweep = 0;
  let lastStickyColor = 0xb363e6ff;

  onCleanup(
    ui.onPlace(() => {
      const vp = ui.viewport.peek();
      const scale = vp.scale > 0 ? vp.scale : 1;
      const blocking = panels.panel.peek() !== "play";
      const entity = actor();
      const aim =
        entity && world.isAlive(entity) && world.has(entity, Aim)
          ? world.get(entity, Aim)
          : undefined;
      const curSample = blocking ? undefined : sample();

      // Update ADS vignette opacity directly (no signal spam!)
      const blend = !blocking && aim ? aim.blend : 0;
      if (vignetteNode) {
        const vigOpacity = blend > 0.01 ? Math.min(0.68, blend * 0.68) : 0;
        setConcealed(vignetteNode, vigOpacity <= 0.005);
        if (vigOpacity > 0.005) {
          placeTransform(vignetteNode, vigTf, 0, 0, 0, 1, vigOpacity);
        }
      }

      // Eye (raw) crosshair position
      if (curSample?.raw) {
        const rx = curSample.raw.x / scale;
        const ry = curSample.raw.y / scale;
        setConcealed(eyeCrosshair, false);
        setConcealed(eyeDot, false);
        placeTransform(eyeCrosshair, eyeTf, rx, ry, 0, 1);
        placeTransform(eyeDot, dotTf, rx, ry, 0, 1);
      } else {
        setConcealed(eyeCrosshair, true);
        setConcealed(eyeDot, true);
      }

      // Muzzle impact reticle position (3D projected)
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
        setConcealed(spreadRing, false);
        if (obstructed) {
          placeTransform(obstructionMarker, obsTf, mx, my, 0, 1, 0.92);
        } else {
          placeTransform(muzzlePip, muzzleTf, mx, my, 0, 1, 0.45);
        }
        placeTransform(spreadRing, spreadTf, mx, my, 0, 1);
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

      // Sticky-aim retention arc around the muzzle reticle (never moves raw cursor)
      const weight =
        !blocking && aim ? stickyRetentionWeight(aim.target, aim.life, aim.contactStep, step()) : 0;
      if (weight > 0.01 && mx !== undefined && my !== undefined) {
        setConcealed(stickyRing, false);
        placeTransform(stickyRing, stickyTf, mx, my, 0, 1, 0.72 * weight);
        const nextSweep = weight * FULL_TURN;
        if (Math.abs(nextSweep - lastStickySweep) > 0.01) {
          lastStickySweep = nextSweep;
          stickySweep.set(nextSweep);
        }
        const nextColor = aim!.zone === "head" ? 0xd9ffd23c : 0xb363e6ff;
        if (nextColor !== lastStickyColor) {
          lastStickyColor = nextColor;
          stickyColor.set(nextColor);
        }
      } else {
        setConcealed(stickyRing, true);
      }

      // Hit / headshot / shield-break markers
      const now = ui.time;
      const hx = mx ?? (curSample?.raw ? curSample.raw.x / scale : vp.width / 2);
      const hy = my ?? (curSample?.raw ? curSample.raw.y / scale : vp.height / 2);

      const hitRemaining = hitUntil - now;
      if (!blocking && hitRemaining > 0) {
        const t = Math.min(1, hitRemaining / HIT_FLASH_SECONDS);
        const popScale = hitHeadshot ? 1 + 0.35 * t : 1 + 0.18 * t;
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
        placeTransform(shieldBreakMarker, shieldTf, hx, hy, 0, 1 + 0.45 * (1 - t), t);
      } else {
        setConcealed(shieldBreakMarker, true);
      }
    }),
  );

  // ADS Zoom badge & optional variable optic toggle (`4×` <-> `8×`)
  const adsBadge = Show(
    () => panels.panel() === "play" && opticState.hasWeapon,
    () =>
      Row(
        {
          position: "absolute",
          right: () => ui.viewport().safeArea.right + 14,
          bottom: () =>
            ui.viewport().safeArea.bottom +
            (touch() ? Math.ceil(164 / Math.max(0.5, ui.viewport().scale)) + 76 : 108),
          gap: 6,
          align: "center",
        },
        [
          Row(
            {
              paddingX: 10,
              paddingY: 5,
              gap: 6,
              align: "center",
              radius: 5,
              background: cardBg,
              borderWidth: 1,
              borderColor: () => (opticState.ads ? lime : subtleBorder),
              hit: "ignoreAll",
            },
            [
              Text(() => (opticState.ads ? label("ADS", "开镜") : label("OPTIC", "瞄具")), {
                fontSize: 10,
                fontWeight: "bold",
                color: () => (opticState.ads ? lime : "#9fb8d4"),
              }),
              Text(() => formatZoomBadge(opticState.opticId, opticState.zoom, prompts), {
                fontSize: 14,
                fontWeight: "bold",
                tabularNumbers: true,
                color: () => (opticState.ads ? gold : textPrimary),
                textWrap: "none",
              }),
            ],
          ),
          Show(
            () => opticState.minZoom < opticState.maxZoom,
            () =>
              Row(
                {
                  role: "button",
                  focusable: false,
                  label: () => label("Toggle Optic Zoom", "切换变倍倍率"),
                  paddingX: 8,
                  paddingY: 5,
                  height: () => (touch() ? 44 : 30),
                  align: "center",
                  radius: 5,
                  background: cardBg,
                  borderWidth: 1,
                  borderColor: strongBorder,
                  hoverStyle: { borderColor: lime, color: lime },
                  onPress: () => {
                    const next =
                      opticState.zoom === opticState.maxZoom
                        ? opticState.minZoom
                        : opticState.maxZoom;
                    commands?.setAdsZoom?.(next);
                  },
                },
                Text(() => `${opticState.minZoom}×↔${opticState.maxZoom}×`, {
                  fontSize: 11,
                  fontWeight: "bold",
                  color: ice,
                  tabularNumbers: true,
                }),
              ),
          ),
        ],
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
      spreadRing,
      stickyRing,
      muzzlePip,
      obstructionMarker,
      eyeCrosshair,
      eyeDot,
      hitMarkerNormal,
      hitMarkerHeadshot,
      shieldBreakMarker,
      adsBadge,
    ],
  );

  return { node, pushFeedback, clearFeedback };
}
