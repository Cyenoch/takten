import { rings, sites } from "@project/tables";
import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import { detAtan2, detCos, detHypot, detSin } from "@takten/math";
import type { TablesApi } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import {
  Box,
  Column,
  FocusScope,
  Icon,
  Row,
  Show,
  Text,
  Vector,
  onCleanup,
  poll,
  pollStore,
  signal,
  useUi,
  type FocusShortcuts,
  type UiChild,
  type UiNode,
} from "@takten/ui";
import { carrierMap } from "../carrier";
import { Motion } from "../control";
import { Deployment } from "../layout";
import { Life, Match, Member, Ring } from "../match";
import { exposed } from "../storm";
import { relief, valleyMap } from "../valley";
import {
  FULL_TURN,
  VALLEY_HALF,
  VALLEY_SIZE,
  amber,
  cardBg,
  clock,
  createPlacedTransform,
  crimson,
  gold,
  ice,
  lime,
  overlayVector,
  padButton,
  placeTransform,
  safeBounds,
  setConcealed,
  strongBorder,
  subtleBorder,
  sunkenBg,
  surfaceBg,
  textMuted,
  textPrimary,
  topRightClearance,
  type PanelController,
  type Prompts,
  type RoyaleCueHooks,
} from "./shared";

export type MapMode = "carrier" | "skydive" | "combat" | "spectator";

export interface MapRingSample {
  readonly phase: "pending" | "waiting" | "closing" | "final";
  readonly round: number;
  readonly centerX: number;
  readonly centerZ: number;
  readonly radius: number;
  readonly remainingSec: number;
  readonly exposed: boolean;
  readonly distanceToEdge: number;
}

export interface MapPreviewRing {
  readonly centerX: number;
  readonly centerZ: number;
  readonly radius: number;
}

export interface MapSafeBearing {
  readonly outsideNext: boolean;
  readonly distanceToSafe: number;
  readonly angleRad: number;
  readonly targetX: number;
  readonly targetZ: number;
}

export interface MapCarrierSample {
  readonly active: boolean;
  readonly route: string;
  readonly hotZone: string;
  readonly startX: number;
  readonly startZ: number;
  readonly endX: number;
  readonly endZ: number;
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly progress: number;
  readonly countdownSec: number;
}

export interface MapSquadMarker {
  readonly entity: EntityId;
  readonly actor: number;
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly isSelf: boolean;
  readonly lifePhase: "alive" | "downed" | "eliminated" | "respawning";
}

export interface TacticalMapSample {
  readonly matchId: number;
  readonly mode: MapMode;
  readonly observedEntity: EntityId;
  readonly observedX: number;
  readonly observedZ: number;
  readonly observedYaw: number;
  readonly currentRing: MapRingSample;
  readonly previewRing: MapPreviewRing;
  readonly safeBearing: MapSafeBearing;
  readonly carrier: MapCarrierSample;
  readonly squadMarkers: readonly MapSquadMarker[];
}

export interface RoyaleTacticalMapOptions {
  readonly app?: App;
  readonly world: World;
  readonly tables: TablesApi;
  readonly match: () => EntityId;
  readonly actor: () => EntityId;
  readonly step: () => number;
  readonly prompts: Prompts;
  readonly panels: PanelController;
  readonly cues?: RoyaleCueHooks;
}

/**
 * Single authoritative simulation sampler shared by the minimap, full 512 m tactical map,
 * HUD countdown, safe-zone bearing arrow, storm wall hook, and storm hum hook across carrier
 * flight, skydive, ground combat, and teammate spectator mode.
 */
export function sampleTacticalMap(
  world: World,
  tables: TablesApi,
  matchEntity: EntityId,
  localActor: EntityId,
  step: number,
  sortedRounds?: readonly { readonly id: number; readonly radius: number }[],
): TacticalMapSample {
  const defaultSample: TacticalMapSample = {
    matchId: 0,
    mode: "combat",
    observedEntity: localActor,
    observedX: 0,
    observedZ: 0,
    observedYaw: 0,
    currentRing: {
      phase: "pending",
      round: 0,
      centerX: 0,
      centerZ: 0,
      radius: detHypot(VALLEY_HALF, VALLEY_HALF),
      remainingSec: 0,
      exposed: false,
      distanceToEdge: detHypot(VALLEY_HALF, VALLEY_HALF),
    },
    previewRing: { centerX: 0, centerZ: 0, radius: 0 },
    safeBearing: { outsideNext: false, distanceToSafe: 0, angleRad: 0, targetX: 0, targetZ: 0 },
    carrier: {
      active: false,
      route: "pending",
      hotZone: "pending",
      startX: 0,
      startZ: 0,
      endX: 0,
      endZ: 0,
      x: 0,
      z: 0,
      yaw: 0,
      progress: 0,
      countdownSec: 0,
    },
    squadMarkers: [],
  };
  if (!matchEntity || !world.isAlive(matchEntity) || !world.has(matchEntity, Match)) {
    return defaultSample;
  }

  const matchComp = world.get(matchEntity, Match);
  const localMember =
    localActor && world.isAlive(localActor) && world.has(localActor, Member)
      ? world.get(localActor, Member)
      : undefined;
  const localLife =
    localActor && world.isAlive(localActor) && world.has(localActor, Life)
      ? world.get(localActor, Life)
      : undefined;

  // Resolve observed entity: switch to surviving Duos partner when spectating
  let observedEntity = localActor;
  let spectating = false;
  if (
    localMember &&
    localLife &&
    (localMember.controller === "observer" || localLife.phase === "eliminated")
  ) {
    for (const candidate of matchComp.roster) {
      if (!candidate || candidate === localActor || !world.isAlive(candidate)) continue;
      if (!world.has(candidate, Member) || !world.has(candidate, Life)) continue;
      if (world.getField(candidate, Member, "squad") !== localMember.squad) continue;
      const phase = world.getField(candidate, Life, "phase");
      if (phase === "alive" || phase === "downed") {
        observedEntity = candidate;
        spectating = true;
        break;
      }
    }
  }

  // Carrier state
  let carrier: MapCarrierSample = defaultSample.carrier;
  if (world.has(matchEntity, Deployment)) {
    const dep = world.get(matchEntity, Deployment);
    if (dep.route !== "pending") {
      const ship = carrierMap(dep, step);
      const active = matchComp.phase === "carrier" || step <= dep.arrival;
      carrier = {
        active,
        route: dep.route,
        hotZone: dep.hotZone,
        startX: dep.startX,
        startZ: dep.startZ,
        endX: dep.endX,
        endZ: dep.endZ,
        x: ship.x,
        z: ship.z,
        yaw: ship.yaw,
        progress: ship.progress,
        countdownSec: Math.ceil(ship.countdown / 60),
      };
    } else {
      carrier = { ...carrier, hotZone: dep.hotZone };
    }
  }

  const obsMotion =
    observedEntity && world.isAlive(observedEntity) && world.has(observedEntity, Motion)
      ? world.get(observedEntity, Motion)
      : undefined;
  const obsPos =
    observedEntity && world.isAlive(observedEntity) && world.has(observedEntity, Transform3D)
      ? world.get(observedEntity, Transform3D)
      : undefined;

  let mode: MapMode = "combat";
  if (spectating) mode = "spectator";
  else if (obsMotion?.phase === "aboard") mode = "carrier";
  else if (
    obsMotion?.phase === "descending" ||
    obsMotion?.phase === "braking" ||
    obsMotion?.phase === "touchdown"
  ) {
    mode = "skydive";
  }

  const observedX = mode === "carrier" && carrier.active ? carrier.x : (obsPos?.x ?? 0);
  const observedZ = mode === "carrier" && carrier.active ? carrier.z : (obsPos?.z ?? 0);
  const observedYaw = mode === "carrier" && carrier.active ? carrier.yaw : (obsMotion?.yaw ?? 0);

  // Squad markers (self + Duos partner)
  const squadMarkers: MapSquadMarker[] = [];
  if (localMember) {
    for (const entity of matchComp.roster) {
      if (
        !entity ||
        !world.isAlive(entity) ||
        !world.has(entity, Member) ||
        !world.has(entity, Life)
      ) {
        continue;
      }
      const m = world.get(entity, Member);
      if (m.squad !== localMember.squad) continue;
      const lifePhase = world.getField(entity, Life, "phase");
      if (lifePhase === "eliminated") continue;
      const motionPhase = world.has(entity, Motion)
        ? world.getField(entity, Motion, "phase")
        : "walking";
      const yaw = world.has(entity, Motion) ? world.getField(entity, Motion, "yaw") : 0;
      const pos = world.has(entity, Transform3D) ? world.get(entity, Transform3D) : undefined;
      const aboard = motionPhase === "aboard" && carrier.active;
      squadMarkers.push({
        entity,
        actor: m.actor,
        x: aboard ? carrier.x : (pos?.x ?? 0),
        z: aboard ? carrier.z : (pos?.z ?? 0),
        yaw: aboard ? carrier.yaw : yaw,
        isSelf: entity === localActor,
        lifePhase,
      });
    }
  }

  // Storm current & preview rings (suppress preview ring while round === 0 before forecast exists)
  let currentRing = defaultSample.currentRing;
  let previewRing = defaultSample.previewRing;
  if (world.has(matchEntity, Ring)) {
    const ring = world.get(matchEntity, Ring);
    const rounds = sortedRounds ?? [...tables.all(rings)].sort((a, b) => a.id - b.id);
    const isExposed = exposed(ring, { x: observedX, z: observedZ });
    const distFromCenter = detHypot(observedX - ring.centerX, observedZ - ring.centerZ);
    const distanceToEdge = ring.phase === "final" ? -distFromCenter : ring.radius - distFromCenter;
    const remainingSec =
      ring.phase === "waiting" || ring.phase === "closing"
        ? Math.max(0, Math.ceil((ring.until - step) / 60))
        : 0;
    currentRing = {
      phase: ring.phase,
      round: ring.round,
      centerX: ring.centerX,
      centerZ: ring.centerZ,
      radius: ring.radius,
      remainingSec,
      exposed: isExposed,
      distanceToEdge,
    };
    if (ring.round > 0 && rounds.length > 0) {
      const idx = Math.max(0, Math.min(rounds.length - 1, ring.round - 1));
      previewRing = {
        centerX: ring.targetX[idx] ?? 0,
        centerZ: ring.targetZ[idx] ?? 0,
        radius: rounds[idx]?.radius ?? 0,
      };
    }
  }

  // Safe-zone bearing toward preview ring (or final centre once forecast exists)
  const dxSafe = previewRing.centerX - observedX;
  const dzSafe = previewRing.centerZ - observedZ;
  const distToNextCenter = detHypot(dxSafe, dzSafe);
  const distanceToSafe =
    currentRing.round > 0 ? Math.max(0, distToNextCenter - previewRing.radius) : 0;
  const outsideNext = currentRing.round > 0 && distanceToSafe > 0.5;
  const safeBearing: MapSafeBearing = {
    outsideNext,
    distanceToSafe,
    angleRad: detAtan2(dzSafe, dxSafe),
    targetX: previewRing.centerX,
    targetZ: previewRing.centerZ,
  };

  return {
    matchId: matchComp.id,
    mode,
    observedEntity,
    observedX,
    observedZ,
    observedYaw,
    currentRing,
    previewRing,
    safeBearing,
    carrier,
    squadMarkers,
  };
}

// Static retained SVG shapes — zero tessellation rebuilds during motion!
const CHEVRON_PATH = "M 8 0 L -6 6 L -3 0 L -6 -6 Z";
const LARGE_CHEVRON_PATH = "M 11 0 L -8 8 L -4 0 L -8 -8 Z";
const CARRIER_SHIP_PATH = "M 11 0 L -7 8 L -3 2 L -9 3 L -9 -3 L -3 -2 L -7 -8 Z";
const BEARING_ARROW_PATH = "M 10 0 L -5 5.5 L -2 0 L -5 -5.5 Z";
const UNIT_LINE_PATH = "M 0 -1.25 L 1 -1.25 L 1 1.25 L 0 1.25 Z";

const MINIMAP_SIZE = 164;
const MINIMAP_GROUND_SPAN = 128;
const MINIMAP_AIR_SPAN = 288;
const GRID_DIVISIONS = 8;

interface ValleyMapGeometry {
  readonly highTerracePath: string;
  readonly midTerracePath: string;
  readonly slopePath: string;
  readonly contourLinesPath: string;
  readonly iceLakePath: string;
  readonly roadCasingPath: string;
  readonly roadSurfacePath: string;
  readonly stationPadsPath: string;
  readonly stationFootprintsPath: string;
}

function rectPath(x0: number, y0: number, x1: number, y1: number): string {
  return `M ${x0.toFixed(1)} ${y0.toFixed(1)} L ${x1.toFixed(1)} ${y0.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x0.toFixed(1)} ${y1.toFixed(1)} Z`;
}

function ribbonPath(ax: number, az: number, bx: number, bz: number, halfWidth: number): string {
  const dx = bx - ax;
  const dz = bz - az;
  const len = detHypot(dx, dz);
  if (len < 1e-3) return "";
  const nx = (-dz / len) * halfWidth;
  const nz = (dx / len) * halfWidth;
  return `M ${(ax + nx).toFixed(1)} ${(az + nz).toFixed(1)} L ${(bx + nx).toFixed(1)} ${(bz + nz).toFixed(1)} L ${(bx - nx).toFixed(1)} ${(bz - nz).toFixed(1)} L ${(ax - nx).toFixed(1)} ${(az - nz).toFixed(1)} Z`;
}

/**
 * Builds static world-space SVG paths (in canonical [-256, 256] metres) once at mount.
 * Moved & scaled solely via GPU `placeTransform` in `ui.onPlace` (zero vector rebuilds).
 */
function buildValleyMapGeometry(tables: TablesApi): ValleyMapGeometry {
  const valley = valleyMap(tables);
  const highSegs: string[] = [];
  const midSegs: string[] = [];
  const slopeSegs: string[] = [];
  const lineSegs: string[] = [];

  for (let i = 1; i < relief.length; i++) {
    const [a, lowY] = relief[i - 1]!;
    const [b, highY] = relief[i]!;
    if (lowY !== highY) {
      slopeSegs.push(rectPath(-VALLEY_HALF, a, VALLEY_HALF, b));
    } else if (lowY >= 15) {
      highSegs.push(rectPath(-VALLEY_HALF, a, VALLEY_HALF, b));
    } else if (lowY >= 8) {
      midSegs.push(rectPath(-VALLEY_HALF, a, VALLEY_HALF, b));
    }
    if (i < relief.length - 1) {
      lineSegs.push(rectPath(-VALLEY_HALF, b - 0.85, VALLEY_HALF, b + 0.85));
    }
  }

  const lake = valley.districts.find((d) => d.id === "ice-lake");
  const iceLakePath = lake
    ? [
        `M ${(lake.x - 16).toFixed(1)} ${(lake.z - 22).toFixed(1)}`,
        `L ${(lake.x + 16).toFixed(1)} ${(lake.z - 22).toFixed(1)}`,
        `L ${(lake.x + 23).toFixed(1)} ${(lake.z - 12).toFixed(1)}`,
        `L ${(lake.x + 22).toFixed(1)} ${(lake.z + 15).toFixed(1)}`,
        `L ${(lake.x + 12).toFixed(1)} ${(lake.z + 23).toFixed(1)}`,
        `L ${(lake.x - 15).toFixed(1)} ${(lake.z + 22).toFixed(1)}`,
        `L ${(lake.x - 23).toFixed(1)} ${(lake.z + 11).toFixed(1)}`,
        `L ${(lake.x - 22).toFixed(1)} ${(lake.z - 14).toFixed(1)} Z`,
      ].join(" ")
    : "M 0 0 Z";

  const roadCasing: string[] = [];
  const roadSurface: string[] = [];
  for (const { from, to } of valley.roads) {
    roadCasing.push(ribbonPath(from.x, from.z, to.x, to.z, 4.2));
    roadSurface.push(ribbonPath(from.x, from.z, to.x, to.z, 2.5));
  }

  const pads: string[] = [];
  const buildings: string[] = [];
  for (const site of valley.districts) {
    pads.push(rectPath(site.x - 28, site.z - 18, site.x + 28, site.z + 18));
    buildings.push(rectPath(site.x - 18, site.z - 12, site.x + 18, site.z + 12));
  }
  for (const outpost of valley.outposts) {
    buildings.push(rectPath(outpost.x - 5.5, outpost.z - 4.5, outpost.x + 5.5, outpost.z + 4.5));
  }

  return {
    highTerracePath: highSegs.join(" ") || "M 0 0 Z",
    midTerracePath: midSegs.join(" ") || "M 0 0 Z",
    slopePath: slopeSegs.join(" ") || "M 0 0 Z",
    contourLinesPath: lineSegs.join(" ") || "M 0 0 Z",
    iceLakePath,
    roadCasingPath: roadCasing.join(" ") || "M 0 0 Z",
    roadSurfacePath: roadSurface.join(" ") || "M 0 0 Z",
    stationPadsPath: pads.join(" ") || "M 0 0 Z",
    stationFootprintsPath: buildings.join(" ") || "M 0 0 Z",
  };
}

const HOT_ZONE_FRAME_PATH =
  "M -24 -17 L -14 -17 L -14 -14.5 L -21.5 -14.5 L -21.5 -8 L -24 -8 Z " +
  "M 14 -17 L 24 -17 L 24 -8 L 21.5 -8 L 21.5 -14.5 L 14 -14.5 Z " +
  "M -24 8 L -21.5 8 L -21.5 14.5 L -14 14.5 L -14 17 L -24 17 Z " +
  "M 21.5 8 L 24 8 L 24 17 L 14 17 L 14 14.5 L 21.5 14.5 Z";

function buildMapCanvas(
  options: RoyaleTacticalMapOptions,
  getSample: () => TacticalMapSample,
  size: () => number,
  fullMap: boolean,
): UiNode {
  const { world, tables, match, prompts } = options;
  const ui = useUi();
  const districts = tables.all(sites);
  const geom = buildValleyMapGeometry(tables);

  // Retained static world-space terrain layers (contours, ice lake, roads, 10 station footprints)
  const prefix = fullMap ? "tactical" : "minimap";
  const terrainLayers = [
    overlayVector(0xff234463, { kind: "path", d: geom.highTerracePath }, `${prefix}-contour-high`),
    overlayVector(0xff193652, { kind: "path", d: geom.midTerracePath }, `${prefix}-contour-mid`),
    overlayVector(0xff142d46, { kind: "path", d: geom.slopePath }, `${prefix}-contour-slope`),
    overlayVector(
      0x4a8bc4e6,
      { kind: "path", d: geom.contourLinesPath },
      `${prefix}-contour-lines`,
    ),
    overlayVector(0xff3b8bb8, { kind: "path", d: geom.iceLakePath }, `${prefix}-ice-lake`),
    overlayVector(0x981f384e, { kind: "path", d: geom.roadCasingPath }, `${prefix}-roads-casing`),
    overlayVector(0xdf8eb4cd, { kind: "path", d: geom.roadSurfacePath }, `${prefix}-roads`),
    overlayVector(0x963a5c78, { kind: "path", d: geom.stationPadsPath }, `${prefix}-station-pads`),
    overlayVector(
      0xffc0dcf0,
      { kind: "path", d: geom.stationFootprintsPath },
      `${prefix}-stations`,
    ),
  ];
  const hotZoneHighlight = overlayVector(
    0xffffd24c,
    { kind: "path", d: HOT_ZONE_FRAME_PATH },
    `${prefix}-hot-zone`,
  );
  const terrainTfs = terrainLayers.map(() => createPlacedTransform());
  const hotZoneTf = createPlacedTransform();

  const hotZoneId = poll(() => {
    const m = match();
    if (!m || !world.isAlive(m) || !world.has(m, Deployment)) return "pending";
    return world.getField(m, Deployment, "hotZone");
  });

  // Minimap POI labels placed via paint-only `placeTransform` (0 layouts, 0 vector rebuilds)
  const minimapPoiNodes = fullMap
    ? []
    : districts.map((site) => {
        const isHot = () => hotZoneId() === site.id;
        return {
          site,
          tf: createPlacedTransform(),
          node: Text(() => prompts.label(site.en, site.cn), {
            position: "absolute",
            left: 0,
            top: 0,
            width: 82,
            fontSize: 9,
            fontWeight: "bold",
            textAlign: "center",
            textWrap: "none",
            color: () => (isHot() ? gold : "#e4f4ff"),
            textOutline: { color: "#04101ee8", width: 1.3 },
            hit: "ignoreAll",
          }),
        };
      });

  // Retained analytic Vector rings (zero topology rebuilds on radius changes!)
  const currentRadiusPx = signal(200);
  const previewRadiusPx = signal(100);
  const previewVisibleSweep = signal(FULL_TURN);
  const exteriorThickness = () => size() * 3;

  const stormFill = Vector({
    position: "absolute",
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    color: 0x668e32d4,
    shape: () => {
      const r = Math.max(0, currentRadiusPx());
      return {
        kind: "arc",
        cx: 0,
        cy: 0,
        inner: r,
        outer: Math.max(1, r + exteriorThickness()),
        start: 0,
        sweep: FULL_TURN,
      };
    },
    source: fullMap ? "tactical-storm-fill" : "minimap-storm-fill",
  });

  const stormRim = Vector({
    position: "absolute",
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    color: 0xffffd880,
    shape: () => {
      const r = Math.max(0, currentRadiusPx());
      return {
        kind: "arc",
        cx: 0,
        cy: 0,
        inner: r,
        outer: Math.max(1.5, r + (fullMap ? 2.2 : 1.8)),
        start: 0,
        sweep: FULL_TURN,
      };
    },
    source: fullMap ? "tactical-storm-rim" : "minimap-storm-rim",
  });

  const previewRingNode = Vector({
    position: "absolute",
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    color: 0xf0ffffff,
    dash: fullMap ? [8, 5] : [5, 4],
    shape: () => {
      const r = Math.max(0, previewRadiusPx());
      return {
        kind: "arc",
        cx: 0,
        cy: 0,
        inner: r,
        outer: Math.max(1, r + (fullMap ? 2 : 1.4)),
        start: 0,
        sweep: previewVisibleSweep,
      };
    },
    source: fullMap ? "tactical-preview-ring" : "minimap-preview-ring",
  });

  // Static Vector shapes moved via `placeTransform` in `ui.onPlace`
  const carrierRouteBar = overlayVector(
    0xd063e6ff,
    { kind: "path", d: UNIT_LINE_PATH },
    fullMap ? "tactical-carrier-line" : "minimap-carrier-line",
  );
  const carrierShipNode = overlayVector(
    0xffffd24c,
    { kind: "path", d: CARRIER_SHIP_PATH },
    fullMap ? "tactical-carrier-ship" : "minimap-carrier-ship",
  );
  const bearingLineNode = overlayVector(
    0xb0d4fa38,
    { kind: "path", d: UNIT_LINE_PATH },
    fullMap ? "tactical-bearing-line" : "minimap-bearing-line",
  );
  const bearingArrowNode = overlayVector(
    0xffd4fa38,
    { kind: "path", d: BEARING_ARROW_PATH },
    fullMap ? "tactical-bearing-arrow" : "minimap-bearing-arrow",
  );
  const selfMarker = overlayVector(
    0xffe4ff2d,
    { kind: "path", d: fullMap ? LARGE_CHEVRON_PATH : CHEVRON_PATH },
    fullMap ? "tactical-self" : "minimap-self",
  );
  const partnerMarker = overlayVector(
    0xff63e6ff,
    { kind: "path", d: fullMap ? LARGE_CHEVRON_PATH : CHEVRON_PATH },
    fullMap ? "tactical-partner" : "minimap-partner",
  );

  // Static 8×8 survey grid lines (full map only, static SVG path -> built once!)
  const gridNode = fullMap
    ? Vector({
        position: "absolute",
        inset: 0,
        color: 0x2ecceeff,
        strokeWidth: 1,
        shape: () => {
          const w = size();
          const cell = w / GRID_DIVISIONS;
          const segs: string[] = [];
          for (let i = 1; i < GRID_DIVISIONS; i++) {
            const p = (i * cell).toFixed(1);
            segs.push(`M ${p} 0 L ${p} ${w.toFixed(1)} M 0 ${p} L ${w.toFixed(1)} ${p}`);
          }
          return { kind: "path", d: segs.join(" ") };
        },
        source: "tactical-survey-grid",
      })
    : undefined;

  const stormFillTf = createPlacedTransform();
  const stormRimTf = createPlacedTransform();
  const previewTf = createPlacedTransform();
  const shipTf = createPlacedTransform();
  const arrowTf = createPlacedTransform();
  const selfTf = createPlacedTransform();
  const partnerTf = createPlacedTransform();
  let lastCurR = -1;
  let lastPrevR = -1;
  let lastPrevSweep = -1;
  let lastRouteX = Number.NaN;
  let lastRouteY = Number.NaN;
  let lastRouteLen = Number.NaN;
  let lastRouteRot = Number.NaN;
  let lastBearX = Number.NaN;
  let lastBearY = Number.NaN;
  let lastBearLen = Number.NaN;
  let lastBearRot = Number.NaN;

  onCleanup(
    ui.onPlace(() => {
      const w = size();
      if (!(w > 0)) return;
      const sample = getSample();
      const span = fullMap
        ? VALLEY_SIZE
        : sample.mode === "carrier" || sample.mode === "skydive"
          ? MINIMAP_AIR_SPAN
          : MINIMAP_GROUND_SPAN;
      const u = w / span;
      const limit = (VALLEY_SIZE - span) / 2;
      const centerX = fullMap ? 0 : Math.max(-limit, Math.min(limit, sample.observedX));
      const centerZ = fullMap ? 0 : Math.max(-limit, Math.min(limit, sample.observedZ));
      const toX = (wx: number) => w / 2 + (wx - centerX) * u;
      const toY = (wz: number) => w / 2 + (wz - centerZ) * u;

      // Static world-space valley terrain layers (pan & zoom purely via GPU transform)
      const worldOriginX = w / 2 - centerX * u;
      const worldOriginY = w / 2 - centerZ * u;
      for (let i = 0; i < terrainLayers.length; i++) {
        placeTransform(terrainLayers[i]!, terrainTfs[i]!, worldOriginX, worldOriginY, 0, u);
      }

      // Highlight active hot-zone compound
      const hotSite = districts.find((d) => d.id === sample.carrier.hotZone);
      if (hotSite) {
        setConcealed(hotZoneHighlight, false);
        placeTransform(
          hotZoneHighlight,
          hotZoneTf,
          toX(hotSite.valleyX),
          toY(hotSite.valleyZ),
          0,
          u,
        );
      } else {
        setConcealed(hotZoneHighlight, true);
      }

      // Crisp minimap POI labels updated with zero layout invalidation
      for (let i = 0; i < minimapPoiNodes.length; i++) {
        const entry = minimapPoiNodes[i]!;
        const px = toX(entry.site.valleyX);
        const py = toY(entry.site.valleyZ);
        const inView = px >= 24 && px <= w - 24 && py >= 10 && py <= w - 18;
        setConcealed(entry.node, !inView);
        if (inView) {
          const lx = Math.max(2, Math.min(w - 84, px - 41));
          placeTransform(entry.node, entry.tf, lx, py + Math.max(5, 12 * u));
        }
      }

      // Current storm ring
      const curR = Math.max(0, sample.currentRing.radius * u);
      if (Math.abs(curR - lastCurR) > 0.1) {
        lastCurR = curR;
        currentRadiusPx.set(curR);
      }
      const sx = toX(sample.currentRing.centerX);
      const sy = toY(sample.currentRing.centerZ);
      placeTransform(stormFill, stormFillTf, sx, sy);
      placeTransform(stormRim, stormRimTf, sx, sy);

      // Next preview ring
      const prevR = Math.max(0, sample.previewRing.radius * u);
      const prevSweep = sample.previewRing.radius > 0 ? FULL_TURN : 0;
      if (Math.abs(prevR - lastPrevR) > 0.1) {
        lastPrevR = prevR;
        previewRadiusPx.set(prevR);
      }
      if (prevSweep !== lastPrevSweep) {
        lastPrevSweep = prevSweep;
        previewVisibleSweep.set(prevSweep);
      }
      placeTransform(
        previewRingNode,
        previewTf,
        toX(sample.previewRing.centerX),
        toY(sample.previewRing.centerZ),
      );

      // Carrier flight path + aircraft
      if (sample.carrier.active) {
        const x0 = toX(sample.carrier.startX);
        const y0 = toY(sample.carrier.startZ);
        const x1 = toX(sample.carrier.endX);
        const y1 = toY(sample.carrier.endZ);
        const len = Math.max(1, detHypot(x1 - x0, y1 - y0));
        const rot = detAtan2(y1 - y0, x1 - x0);
        setConcealed(carrierRouteBar, false);
        setConcealed(carrierShipNode, false);
        if (
          Math.abs(x0 - lastRouteX) > 0.1 ||
          Math.abs(y0 - lastRouteY) > 0.1 ||
          Math.abs(len - lastRouteLen) > 0.2 ||
          Math.abs(rot - lastRouteRot) > 1e-3
        ) {
          lastRouteX = x0;
          lastRouteY = y0;
          lastRouteLen = len;
          lastRouteRot = rot;
          carrierRouteBar.animate({ x: x0, y: y0, rotate: rot, scaleX: len }, "none");
        }
        placeTransform(
          carrierShipNode,
          shipTf,
          toX(sample.carrier.x),
          toY(sample.carrier.z),
          -Math.PI / 2 - sample.carrier.yaw,
        );
      } else {
        setConcealed(carrierRouteBar, true);
        setConcealed(carrierShipNode, true);
      }

      // Safe-zone bearing line & arrow when outside next safe zone
      const ox = toX(sample.observedX);
      const oy = toY(sample.observedZ);
      if (sample.safeBearing.outsideNext) {
        const tx = toX(sample.safeBearing.targetX);
        const ty = toY(sample.safeBearing.targetZ);
        const totalDist = detHypot(tx - ox, ty - oy);
        const arrowDist = fullMap
          ? Math.max(14, totalDist - prevR)
          : Math.min(w * 0.36, Math.max(18, totalDist - prevR));
        const angle = sample.safeBearing.angleRad;
        setConcealed(bearingLineNode, false);
        setConcealed(bearingArrowNode, false);
        if (
          Math.abs(ox - lastBearX) > 0.1 ||
          Math.abs(oy - lastBearY) > 0.1 ||
          Math.abs(arrowDist - lastBearLen) > 0.2 ||
          Math.abs(angle - lastBearRot) > 1e-3
        ) {
          lastBearX = ox;
          lastBearY = oy;
          lastBearLen = arrowDist;
          lastBearRot = angle;
          bearingLineNode.animate({ x: ox, y: oy, rotate: angle, scaleX: arrowDist }, "none");
        }
        const ax = ox + detCos(angle) * arrowDist;
        const ay = oy + detSin(angle) * arrowDist;
        placeTransform(bearingArrowNode, arrowTf, ax, ay, angle);
      } else {
        setConcealed(bearingLineNode, true);
        setConcealed(bearingArrowNode, true);
      }

      // Squad markers (self + Duos partner)
      const selfEntry = sample.squadMarkers.find((m) => m.isSelf);
      const partnerEntry = sample.squadMarkers.find((m) => !m.isSelf);
      if (selfEntry) {
        setConcealed(selfMarker, false);
        placeTransform(
          selfMarker,
          selfTf,
          toX(selfEntry.x),
          toY(selfEntry.z),
          -Math.PI / 2 - selfEntry.yaw,
        );
      } else {
        setConcealed(selfMarker, true);
      }
      if (partnerEntry) {
        setConcealed(partnerMarker, false);
        placeTransform(
          partnerMarker,
          partnerTf,
          toX(partnerEntry.x),
          toY(partnerEntry.z),
          -Math.PI / 2 - partnerEntry.yaw,
        );
      } else {
        setConcealed(partnerMarker, true);
      }
    }),
  );

  return Box(
    {
      width: size,
      height: size,
      overflow: "hidden",
      radius: 6,
      background: "#0d2238",
      outlineWidth: 1.5,
      outlineColor: "#89c2eb78",
      hit: "ignoreAll",
    },
    [
      ...terrainLayers,
      hotZoneHighlight,
      gridNode,
      stormFill,
      stormRim,
      previewRingNode,
      carrierRouteBar,
      carrierShipNode,
      bearingLineNode,
      bearingArrowNode,
      ...minimapPoiNodes.map((entry) => entry.node),
      partnerMarker,
      selfMarker,
      ...(fullMap
        ? districts.map((site) => {
            const isHot = () => hotZoneId() === site.id;
            const anchor = (val: number) => (0.5 + val / VALLEY_SIZE) * size();
            const labelW = () => Math.min(130, size() * 0.24);
            return Text(() => prompts.label(site.en, site.cn), {
              position: "absolute",
              left: () => anchor(site.valleyX) - labelW() / 2,
              top: () => anchor(site.valleyZ) + Math.max(8, size() * 0.026),
              width: labelW,
              fontSize: () => Math.min(13, Math.max(10, size() / 46)),
              fontWeight: "bold",
              textAlign: "center",
              textWrap: "none",
              color: () => (isHot() ? gold : "#eef7ff"),
              textOutline: { color: "#04101ee8", width: 1.5 },
            });
          })
        : []),
    ],
  );
}

/**
 * Task 8.7 Royale Minimap + Toggleable 512 m Full-Valley Tactical Map, reading from one committed
 * simulation sample across carrier flight, skydive, ground combat, and teammate spectating.
 */
export function royaleTacticalMap(options: RoyaleTacticalMapOptions): UiChild {
  const { app, world, tables, match, actor, step, prompts, panels, cues } = options;
  const { label, touch, pad } = prompts;
  const ui = useUi();

  // Pre-sort rings once at mount and share one committed sample per UI frame across minimap,
  // full tactical map, HUD countdown, and storm cue hooks. Track frame count via `ui.onFrame`
  // (never dev-only `ui.frameSeq`) and `world.restoreCount` so production builds always refresh.
  const sortedRounds = [...tables.all(rings)].sort((a, b) => a.id - b.id);
  let sampleFrame = 0;
  onCleanup(
    ui.onFrame(() => {
      sampleFrame++;
    }),
  );
  let cachedFrame = -1;
  let cachedRestore = -1;
  let cachedStep = -1;
  let cachedMatch = 0 as EntityId;
  let cachedActor = 0 as EntityId;
  let cachedSample: TacticalMapSample | undefined;

  function currentSample(): TacticalMapSample {
    const f = sampleFrame;
    const r = world.restoreCount;
    const s = step();
    const m = match();
    const a = actor();
    if (
      cachedSample &&
      cachedFrame === f &&
      cachedRestore === r &&
      cachedStep === s &&
      cachedMatch === m &&
      cachedActor === a
    ) {
      return cachedSample;
    }
    cachedFrame = f;
    cachedRestore = r;
    cachedStep = s;
    cachedMatch = m;
    cachedActor = a;
    cachedSample = sampleTacticalMap(world, tables, m, a, s, sortedRounds);
    return cachedSample;
  }

  // Discrete HUD storm readout (throttles distance meters to avoid consecutive-frame signal spam
  // even during high-speed skydiving or fast-forwarded test loops).
  let lastDistMeters = -1;
  let lastDistFrame = -10;
  let hudFrame = 0;
  const hud = pollStore(() => {
    hudFrame++;
    const s = currentSample();
    const rawDist = Math.ceil(s.safeBearing.distanceToSafe);
    if (
      lastDistMeters < 0 ||
      (rawDist === 0) !== (lastDistMeters === 0) ||
      hudFrame - lastDistFrame >= 6
    ) {
      lastDistMeters = rawDist;
      lastDistFrame = hudFrame;
    }
    return {
      mode: s.mode,
      round: s.currentRing.round,
      phase: s.currentRing.phase,
      remainingSec: s.currentRing.remainingSec,
      exposed: s.currentRing.exposed,
      distanceToSafe: lastDistMeters,
      outsideNext: s.safeBearing.outsideNext,
      carrierActive: s.carrier.active,
      carrierCountdown: s.carrier.countdownSec,
      hotZone: s.carrier.hotZone,
    };
  });

  // Storm wall, hum, and 3-2-1 warning cue hooks driven cleanly from the same simulation sample
  const warnedKeys = new Set<string>();
  let lastMatchId = -1;
  let lastWallSig = "";
  let lastHumDist = Number.NaN;
  let lastHumExposed = false;
  let lastHumActive = false;

  if (app) {
    onCleanup(
      app.onTimelineSeek(() => {
        cachedSample = undefined;
        warnedKeys.clear();
        lastWallSig = "";
        lastHumDist = Number.NaN;
      }),
    );
  }

  onCleanup(
    ui.onPlace(() => {
      if (!cues) return;
      const s = currentSample();
      if (s.matchId !== lastMatchId) {
        lastMatchId = s.matchId;
        warnedKeys.clear();
        lastWallSig = "";
        lastHumDist = Number.NaN;
      }
      const { currentRing } = s;
      const wallSig = `${s.matchId}:${currentRing.phase}:${Math.round(currentRing.centerX * 10)}:${Math.round(currentRing.centerZ * 10)}:${Math.round(currentRing.radius * 10)}`;
      if (wallSig !== lastWallSig) {
        lastWallSig = wallSig;
        cues.onStormWall?.(
          currentRing.centerX,
          currentRing.centerZ,
          currentRing.radius,
          currentRing.phase,
        );
      }
      const active = currentRing.phase !== "pending";
      if (
        active !== lastHumActive ||
        currentRing.exposed !== lastHumExposed ||
        Math.abs(currentRing.distanceToEdge - lastHumDist) > 0.5
      ) {
        lastHumActive = active;
        lastHumExposed = currentRing.exposed;
        lastHumDist = currentRing.distanceToEdge;
        cues.onStormHum?.(currentRing.distanceToEdge, currentRing.exposed, active);
      }
      if (
        currentRing.phase === "waiting" &&
        currentRing.round > 0 &&
        currentRing.remainingSec >= 1 &&
        currentRing.remainingSec <= 3
      ) {
        const key = `${s.matchId}:${currentRing.round}:${currentRing.remainingSec}`;
        if (!warnedKeys.has(key)) {
          warnedKeys.add(key);
          cues.onStormWarning?.(currentRing.round, currentRing.remainingSec);
        }
      }
    }),
  );

  const ringStatusText = () => {
    if (hud.exposed) return label("IN STORM", "圈外受伤");
    if (hud.phase === "final") return label("FINAL STORM", "终圈风暴");
    if (hud.phase === "closing") return label(`R${hud.round} CLOSING`, `第${hud.round}圈收缩`);
    if (hud.phase === "waiting") return label(`R${hud.round} IN`, `距第${hud.round}圈`);
    return hud.carrierActive
      ? label("CARRIER ROUTE", "运输机航线")
      : label("STORM READY", "风暴待命");
  };

  // Persistent Minimap + HUD Storm Countdown pill (top-left safe area)
  const minimapWidget = Column(
    {
      position: "absolute",
      left: () => ui.viewport().safeArea.left + 12,
      top: () => ui.viewport().safeArea.top + 12,
      gap: 6,
      align: "start",
    },
    [
      Box(
        {
          role: "button",
          focusable: false,
          label: () => label("Open Tactical Map", "打开战术地图"),
          onPress: () => panels.toggle("map"),
        },
        buildMapCanvas(options, currentSample, () => MINIMAP_SIZE, false),
      ),
      Column(
        {
          width: MINIMAP_SIZE,
          paddingX: 8,
          paddingY: 5,
          gap: 2,
          radius: 5,
          background: cardBg,
          borderWidth: 1,
          borderColor: () =>
            hud.exposed ? crimson : hud.phase === "closing" ? amber : subtleBorder,
          hit: "ignoreAll",
        },
        [
          Row({ width: "100%", justify: "between", align: "center" }, [
            Text(ringStatusText, {
              width: 96,
              fontSize: 11,
              fontWeight: "bold",
              textWrap: "none",
              textOverflow: "ellipsis",
              color: () => (hud.exposed ? crimson : hud.phase === "closing" ? amber : ice),
            }),
            Show(
              () => hud.phase === "waiting" || hud.phase === "closing",
              () =>
                Text(() => clock(hud.remainingSec), {
                  width: 44,
                  textAlign: "end",
                  textWrap: "none",
                  textOverflow: "ellipsis",
                  fontSize: 13,
                  fontWeight: "bold",
                  tabularNumbers: true,
                  color: textPrimary,
                }),
            ),
          ]),
          Show(
            () => hud.outsideNext && hud.phase !== "pending",
            () =>
              Text(
                () => label(`${hud.distanceToSafe} m to safe`, `距安全区 ${hud.distanceToSafe} 米`),
                {
                  width: MINIMAP_SIZE - 16,
                  textWrap: "none",
                  textOverflow: "ellipsis",
                  fontSize: 10,
                  fontWeight: "bold",
                  color: lime,
                  tabularNumbers: true,
                },
              ),
          ),
          Show(
            () => hud.carrierActive && hud.carrierCountdown > 0,
            () =>
              Text(
                () =>
                  label(`Launch in ${hud.carrierCountdown}s`, `${hud.carrierCountdown}秒后可跳伞`),
                {
                  fontSize: 10,
                  fontWeight: "bold",
                  color: gold,
                  tabularNumbers: true,
                },
              ),
          ),
        ],
      ),
    ],
  );

  // Full 512 m Valley Tactical Map overlay
  const fullMapOverlay = Show(
    () => panels.panel() === "map",
    () => {
      const bounds = () => safeBounds(ui.viewport(), 14);
      const mapDim = () => Math.max(240, Math.min(bounds().height - 36, bounds().width - 230));
      const fade = { opacity: 0, transition: "fast" as const };
      const mapShortcuts: FocusShortcuts = {
        closeMap: {
          keys: ["KeyM"],
          gamepadButtons: [12],
          navigation: true,
          onPress: () => panels.close(),
        },
      };

      return FocusScope(
        {
          role: "dialog",
          label: () => label("Valley Tactical Map", "山谷战术地图"),
          position: "absolute",
          inset: 0,
          hit: "block",
          wrapFocus: true,
          shortcuts: mapShortcuts,
          align: "center",
          justify: "center",
          background: "#020b18e0",
          enter: fade,
          exit: fade,
          onBack: () => {
            panels.close();
            return true;
          },
        },
        () => [
          Row(
            {
              padding: 14,
              gap: 14,
              radius: 8,
              background: surfaceBg,
              borderWidth: 1,
              borderColor: strongBorder,
              align: "start",
            },
            [
              buildMapCanvas(options, currentSample, mapDim, true),
              Column({ width: 196, gap: 10, align: "start" }, [
                Text(label("512 m VALLEY MAP", "512米 山谷地图"), {
                  fontSize: 15,
                  fontWeight: "bold",
                  italic: true,
                  color: lime,
                }),
                Column(
                  {
                    width: "100%",
                    padding: 8,
                    gap: 4,
                    radius: 5,
                    background: sunkenBg,
                    borderWidth: 1,
                    borderColor: subtleBorder,
                  },
                  [
                    Text(ringStatusText, {
                      fontSize: 12,
                      fontWeight: "bold",
                      color: () => (hud.exposed ? crimson : amber),
                    }),
                    Show(
                      () => hud.phase === "waiting" || hud.phase === "closing",
                      () =>
                        Text(() => clock(hud.remainingSec), {
                          fontSize: 28,
                          fontWeight: "bold",
                          italic: true,
                          tabularNumbers: true,
                          color: textPrimary,
                        }),
                    ),
                    Text(
                      () =>
                        hud.outsideNext
                          ? label(
                              `${hud.distanceToSafe} m to next ring`,
                              `距下一安全区 ${hud.distanceToSafe} 米`,
                            )
                          : label("Inside next safe zone", "位于下一安全区内"),
                      { fontSize: 11, color: () => (hud.outsideNext ? gold : lime) },
                    ),
                  ],
                ),
                Column({ gap: 5, width: "100%" }, [
                  Text(label("LEGEND", "图例"), {
                    fontSize: 11,
                    fontWeight: "bold",
                    color: textMuted,
                  }),
                  Text(label("● Lime: You · Safe Bearing", "● 亮绿：本人与安全方向"), {
                    fontSize: 11,
                    color: lime,
                  }),
                  Text(label("● Cyan: Squadmate · Carrier", "● 青色：队友与运输机航线"), {
                    fontSize: 11,
                    color: ice,
                  }),
                  Text(label("● Gold: Hot Zone · Ship", "● 金色：高物资区与运输机"), {
                    fontSize: 11,
                    color: gold,
                  }),
                  Text(label("○ White Dashed: Next Ring", "○ 白色虚线：下一安全区"), {
                    fontSize: 11,
                    color: textPrimary,
                  }),
                  Text(label("64 m per grid square", "每格 64 米"), {
                    fontSize: 11,
                    color: textMuted,
                  }),
                ]),
                Row(
                  {
                    role: "button",
                    focusable: true,
                    autoFocus: true,
                    label: () => label("Close Tactical Map", "关闭战术地图"),
                    height: 38,
                    paddingX: 12,
                    gap: 6,
                    align: "center",
                    radius: 5,
                    background: cardBg,
                    borderWidth: 1,
                    borderColor: strongBorder,
                    hoverStyle: { borderColor: lime, color: lime },
                    focusStyle: { borderColor: lime, outlineWidth: 2, outlineColor: "#ffffff" },
                    onPress: () => panels.close(),
                  },
                  [
                    Icon({ name: "close", size: 14 }),
                    Text(
                      () =>
                        touch()
                          ? label("Close", "关闭")
                          : pad()
                            ? `${label("Close", "关闭")} [${padButton(prompts, 1)}]`
                            : `${label("Close", "关闭")} [M]`,
                      { fontSize: 12, fontWeight: "bold" },
                    ),
                  ],
                ),
              ]),
            ],
          ),
          // Top-right mini-game capsule clearance reference
          Box({
            position: "absolute",
            top: () => topRightClearance(ui.viewport(), 8, 8).top,
            right: () => topRightClearance(ui.viewport(), 8, 8).right,
            width: 0,
            height: 0,
            hit: "ignoreAll",
          }),
        ],
      );
    },
  );

  return [minimapWidget, fullMapOverlay];
}
