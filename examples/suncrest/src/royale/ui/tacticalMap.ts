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
  Row,
  Show,
  Text,
  Vector,
  onCleanup,
  poll,
  pollStore,
  signal,
  useUi,
  type Color,
  type FocusShortcuts,
  type UiChild,
  type UiNode,
  type UiPointerEvent,
} from "@takten/ui";
import { carrierMap } from "../carrier";
import { Motion } from "../control";
import { Deployment } from "../layout";
import { Life, Match, Member, Ring } from "../match";
import { exposed } from "../storm";
import { valleyMap } from "../valley";
import { chamferFramePath, slantedPlatePath } from "./icons";
import {
  FULL_TURN,
  VALLEY_HALF,
  VALLEY_SIZE,
  amber,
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
  textMuted,
  textPrimary,
  topRightClearance,
  type LocalTacticalPing,
  type PanelController,
  type Prompts,
  type RoyaleCueHooks,
  type RoyaleUiCommands,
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
  readonly commands?: RoyaleUiCommands;
  readonly localPing?: () => LocalTacticalPing | undefined;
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
const FOV_CONE_PATH = "M 0 0 L -22 -44 L 22 -44 Z";
const PING_DIAMOND_PATH = "M 0 -7 L 7 0 L 0 7 L -7 0 Z";

const MINIMAP_SIZE = 176;
const MINIMAP_GROUND_SPAN = 132;
const MINIMAP_AIR_SPAN = 288;
const GRID_DIVISIONS = 8;

function mapKeycapBadge(keyText: string | (() => string), accent: Color = textPrimary): UiChild {
  return Box(
    {
      minWidth: 20,
      height: 18,
      paddingX: 5,
      align: "center",
      justify: "center",
      background: "#16202de8",
      borderWidth: 1,
      borderColor: "#ffffff38",
    },
    Text(keyText, {
      fontSize: 9,
      fontWeight: "bold",
      color: accent,
      textWrap: "none",
    }),
  );
}

function ringIconNode(getRound: () => number, getColor: () => number): UiChild {
  return Box(
    {
      width: 22,
      height: 22,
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
        color: getColor,
        shape: {
          kind: "arc",
          cx: 11,
          cy: 11,
          inner: 8.5,
          outer: 10.5,
          start: 0,
          sweep: FULL_TURN,
        },
        source: "minimap-ring-emblem",
      }),
      Text(() => String(Math.max(1, getRound())), {
        fontSize: 10,
        fontWeight: "bold",
        tabularNumbers: true,
        color: textPrimary,
        textShadow: { color: "#000000d8", x: 0, y: 1 },
        textWrap: "none",
      }),
    ],
  );
}

interface ContourBatch {
  readonly color: number;
  readonly width: number;
  readonly path: string;
}

interface ValleyMapGeometry {
  readonly lowBandPaths: readonly string[];
  readonly midBandPaths: readonly string[];
  readonly highBandPaths: readonly string[];
  readonly ridgeBandPaths: readonly string[];
  readonly contourLines: readonly ContourBatch[];
  readonly riverPath: string;
  readonly basinPath: string;
  readonly roadCasingPaths: readonly string[];
  readonly roadSurfacePaths: readonly string[];
  readonly stationPadsPaths: readonly string[];
  readonly stationFootprintsPaths: readonly string[];
}

function rectPath(x0: number, y0: number, x1: number, y1: number): string {
  return `M ${x0.toFixed(1)} ${y0.toFixed(1)} L ${x1.toFixed(1)} ${y0.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x0.toFixed(1)} ${y1.toFixed(1)} Z`;
}

function rotatedRectPath(cx: number, cz: number, hw: number, hh: number, angleRad: number): string {
  const c = detCos(angleRad);
  const s = detSin(angleRad);
  const corners: readonly [number, number][] = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  return (
    corners
      .map(([lx, lz], i) => {
        const x = cx + lx * c - lz * s;
        const z = cz + lx * s + lz * c;
        return `${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${z.toFixed(1)}`;
      })
      .join(" ") + " Z"
  );
}

function polygonPath(pts: readonly (readonly [number, number])[]): string {
  return (
    pts.map(([x, y], i) => `${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`).join(" ") +
    " Z"
  );
}

function regularPolyPath(cx: number, cz: number, radius: number, sides = 10): string {
  const pts: [number, number][] = [];
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * FULL_TURN;
    pts.push([cx + detCos(a) * radius, cz + detSin(a) * radius]);
  }
  return polygonPath(pts);
}

function chamferRectPath(cx: number, cz: number, hx: number, hz: number, cut: number): string {
  return polygonPath([
    [cx - hx + cut, cz - hz],
    [cx + hx - cut, cz - hz],
    [cx + hx, cz - hz + cut],
    [cx + hx, cz + hz - cut],
    [cx + hx - cut, cz + hz],
    [cx - hx + cut, cz + hz],
    [cx - hx, cz + hz - cut],
    [cx - hx, cz - hz + cut],
  ]);
}

function smoothPolylineRibbon(
  pts: readonly (readonly [number, number])[],
  halfWidth: number | ((t: number) => number),
): string {
  if (pts.length < 2) return "";
  const left: [number, number][] = [];
  const right: [number, number][] = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)]!;
    const next = pts[Math.min(pts.length - 1, i + 1)]!;
    const dx = next[0] - prev[0];
    const dz = next[1] - prev[1];
    const len = Math.max(1e-3, detHypot(dx, dz));
    const t = i / (pts.length - 1);
    const w = typeof halfWidth === "function" ? halfWidth(t) : halfWidth;
    const nx = (-dz / len) * w;
    const nz = (dx / len) * w;
    left.push([pts[i]![0] + nx, pts[i]![1] + nz]);
    right.push([pts[i]![0] - nx, pts[i]![1] - nz]);
  }
  return polygonPath([...left, ...right.reverse()]);
}

/** Splits subpath strings cleanly by command count so no single SVG `path` exceeds `256` commands. */
function chunkPathSegments(segments: readonly string[], maxCommands = 180): string[] {
  const out: string[] = [];
  let batch: string[] = [];
  let cmds = 0;
  for (const seg of segments) {
    if (!seg) continue;
    let segCmds = 0;
    for (let i = 0; i < seg.length; i++) {
      const ch = seg.charCodeAt(i);
      if (ch === 77 || ch === 76 || ch === 90) segCmds++; // 'M', 'L', 'Z'
    }
    if (batch.length > 0 && cmds + segCmds > maxCommands) {
      out.push(batch.join(" "));
      batch = [];
      cmds = 0;
    }
    batch.push(seg);
    cmds += segCmds;
  }
  if (batch.length > 0) out.push(batch.join(" "));
  return out;
}

/** Samples smooth filled marching-squares elevation band polygons (`mask 1..15`) at `threshold`. */
function marchingFilledBand(grid: Float32Array, n: number, threshold: number): string[] {
  const cell = VALLEY_SIZE / n;
  const polys: string[] = [];
  const interp = (a: number, b: number, h0: number, h1: number) => {
    const denom = h1 - h0;
    const t = Math.abs(denom) < 1e-5 ? 0.5 : Math.max(0, Math.min(1, (threshold - h0) / denom));
    return a + (b - a) * t;
  };

  for (let gz = 0; gz < n; gz++) {
    const z0 = -VALLEY_HALF + gz * cell;
    const z1 = z0 + cell;
    let fullRunStart = -1;

    const flushRun = (gxEnd: number) => {
      if (fullRunStart < 0) return;
      const rx0 = -VALLEY_HALF + fullRunStart * cell;
      const rx1 = -VALLEY_HALF + gxEnd * cell;
      polys.push(rectPath(rx0 - 0.12, z0 - 0.12, rx1 + 0.12, z1 + 0.12));
      fullRunStart = -1;
    };

    for (let gx = 0; gx < n; gx++) {
      const x0 = -VALLEY_HALF + gx * cell;
      const x1 = x0 + cell;
      const h00 = grid[gx * (n + 1) + gz]!;
      const h10 = grid[(gx + 1) * (n + 1) + gz]!;
      const h11 = grid[(gx + 1) * (n + 1) + (gz + 1)]!;
      const h01 = grid[gx * (n + 1) + (gz + 1)]!;
      const mask =
        (h00 >= threshold ? 1 : 0) |
        (h10 >= threshold ? 2 : 0) |
        (h11 >= threshold ? 4 : 0) |
        (h01 >= threshold ? 8 : 0);

      if (mask === 15) {
        if (fullRunStart < 0) fullRunStart = gx;
        continue;
      }
      flushRun(gx);
      if (mask === 0) continue;

      const e0: [number, number] = [interp(x0, x1, h00, h10), z0];
      const e1: [number, number] = [x1, interp(z0, z1, h10, h11)];
      const e2: [number, number] = [interp(x0, x1, h01, h11), z1];
      const e3: [number, number] = [x0, interp(z0, z1, h00, h01)];
      const tl: [number, number] = [x0, z0];
      const tr: [number, number] = [x1, z0];
      const br: [number, number] = [x1, z1];
      const bl: [number, number] = [x0, z1];

      switch (mask) {
        case 1:
          polys.push(polygonPath([tl, e0, e3]));
          break;
        case 2:
          polys.push(polygonPath([e0, tr, e1]));
          break;
        case 3:
          polys.push(polygonPath([tl, tr, e1, e3]));
          break;
        case 4:
          polys.push(polygonPath([e1, br, e2]));
          break;
        case 5:
          polys.push(polygonPath([tl, e0, e3]));
          polys.push(polygonPath([e1, br, e2]));
          break;
        case 6:
          polys.push(polygonPath([e0, tr, br, e2]));
          break;
        case 7:
          polys.push(polygonPath([tl, tr, br, e2, e3]));
          break;
        case 8:
          polys.push(polygonPath([e3, e2, bl]));
          break;
        case 9:
          polys.push(polygonPath([tl, e0, e2, bl]));
          break;
        case 10:
          polys.push(polygonPath([e0, tr, e1]));
          polys.push(polygonPath([e3, e2, bl]));
          break;
        case 11:
          polys.push(polygonPath([tl, tr, e1, e2, bl]));
          break;
        case 12:
          polys.push(polygonPath([e3, e1, br, bl]));
          break;
        case 13:
          polys.push(polygonPath([tl, e0, e1, br, bl]));
          break;
        case 14:
          polys.push(polygonPath([e0, tr, br, bl, e3]));
          break;
      }
    }
    flushRun(n);
  }
  return polys;
}

/** Samples marching-squares contour segments on a height grid at `threshold`. */
function marchingContours(grid: Float32Array, n: number, threshold: number): string[] {
  const cell = VALLEY_SIZE / n;
  const segs: string[] = [];
  const interp = (a: number, b: number, h0: number, h1: number) => {
    const denom = h1 - h0;
    const t = Math.abs(denom) < 1e-5 ? 0.5 : Math.max(0, Math.min(1, (threshold - h0) / denom));
    return a + (b - a) * t;
  };
  for (let gx = 0; gx < n; gx++) {
    const x0 = -VALLEY_HALF + gx * cell;
    const x1 = x0 + cell;
    for (let gz = 0; gz < n; gz++) {
      const z0 = -VALLEY_HALF + gz * cell;
      const z1 = z0 + cell;
      const h00 = grid[gx * (n + 1) + gz]!;
      const h10 = grid[(gx + 1) * (n + 1) + gz]!;
      const h11 = grid[(gx + 1) * (n + 1) + (gz + 1)]!;
      const h01 = grid[gx * (n + 1) + (gz + 1)]!;
      const mask =
        (h00 >= threshold ? 1 : 0) |
        (h10 >= threshold ? 2 : 0) |
        (h11 >= threshold ? 4 : 0) |
        (h01 >= threshold ? 8 : 0);
      if (mask === 0 || mask === 15) continue;
      // Edge crossings: 0=top(h00-h10), 1=right(h10-h11), 2=bottom(h01-h11), 3=left(h00-h01)
      const pt = (edge: number): [number, number] => {
        switch (edge) {
          case 0:
            return [interp(x0, x1, h00, h10), z0];
          case 1:
            return [x1, interp(z0, z1, h10, h11)];
          case 2:
            return [interp(x0, x1, h01, h11), z1];
          default:
            return [x0, interp(z0, z1, h00, h01)];
        }
      };
      const addEdge = (a: number, b: number) => {
        const [ax, ay] = pt(a);
        const [bx, by] = pt(b);
        segs.push(`M ${ax.toFixed(1)} ${ay.toFixed(1)} L ${bx.toFixed(1)} ${by.toFixed(1)}`);
      };
      switch (mask) {
        case 1:
        case 14:
          addEdge(3, 0);
          break;
        case 2:
        case 13:
          addEdge(0, 1);
          break;
        case 3:
        case 12:
          addEdge(3, 1);
          break;
        case 4:
        case 11:
          addEdge(1, 2);
          break;
        case 5:
          addEdge(3, 0);
          addEdge(1, 2);
          break;
        case 6:
        case 9:
          addEdge(0, 2);
          break;
        case 7:
        case 8:
          addEdge(3, 2);
          break;
        case 10:
          addEdge(0, 1);
          addEdge(3, 2);
          break;
      }
    }
  }
  return segs;
}

/**
 * Builds smooth world-space topographic SVG paths (in canonical [-256, 256] metres) once at mount
 * from `valley.elevation(x, z)`, organic hydro reservoir/river channels, curved highways, and
 * distinct per-POI architectural silhouettes. Moved & scaled solely via GPU `placeTransform`.
 */
function buildValleyMapGeometry(tables: TablesApi): ValleyMapGeometry {
  const valley = valleyMap(tables);

  // Smooth 44x44 height grid for marching-squares contour bands & dense 2.5m isolines
  const cN = 44;
  const cGrid = new Float32Array((cN + 1) * (cN + 1));
  for (let gx = 0; gx <= cN; gx++) {
    const x = -VALLEY_HALF + (gx / cN) * VALLEY_SIZE;
    for (let gz = 0; gz <= cN; gz++) {
      const z = -VALLEY_HALF + (gz / cN) * VALLEY_SIZE;
      cGrid[gx * (cN + 1) + gz] = valley.elevation(x, z);
    }
  }

  const lowBandPaths = chunkPathSegments(marchingFilledBand(cGrid, cN, 2.2), 160);
  const midBandPaths = chunkPathSegments(marchingFilledBand(cGrid, cN, 6.2), 160);
  const highBandPaths = chunkPathSegments(marchingFilledBand(cGrid, cN, 11.2), 160);
  const ridgeBandPaths = chunkPathSegments(marchingFilledBand(cGrid, cN, 16.5), 160);

  const contourLevels: readonly { level: number; color: number; width: number }[] = [
    { level: 2.5, color: 0x30b29b70, width: 0.6 },
    { level: 5.0, color: 0x38bfa578, width: 0.65 },
    { level: 7.5, color: 0x42cbb080, width: 0.75 },
    { level: 10.0, color: 0x4cd6b988, width: 0.8 },
    { level: 12.5, color: 0x56e0c290, width: 0.85 },
    { level: 15.0, color: 0x62e8cb98, width: 0.9 },
    { level: 17.5, color: 0x6cf2d6a6, width: 1.0 },
    { level: 20.0, color: 0x76fae4b8, width: 1.1 },
  ];
  const contourLines: ContourBatch[] = [];
  for (const { level, color, width } of contourLevels) {
    const segs = marchingContours(cGrid, cN, level);
    for (const chunk of chunkPathSegments(segs, 180)) {
      contourLines.push({ color, width, path: chunk });
    }
  }

  // Smooth multi-point canyon river feeding Hydro Basin & draining SE
  const riverPts: readonly [number, number][] = [
    [92, -238],
    [84, -206],
    [72, -174],
    [58, -142],
    [24, -108],
    [-12, -84],
    [-34, -56],
    [-64, -18],
    [-90, 10],
    [-104, 32],
    [-88, 68],
    [-66, 98],
    [-46, 130],
    [-22, 162],
    [4, 190],
    [28, 224],
  ];
  const riverPath =
    smoothPolylineRibbon(riverPts, (t) => 2.6 + detSin(t * Math.PI) * 1.4) || "M 0 0 Z";

  const basin = valley.districts.find((d) => d.id === "basin");
  const basinPath = basin
    ? polygonPath([
        [basin.x - 16, basin.z - 25],
        [basin.x + 6, basin.z - 26],
        [basin.x + 21, basin.z - 20],
        [basin.x + 28, basin.z - 7],
        [basin.x + 27, basin.z + 11],
        [basin.x + 17, basin.z + 23],
        [basin.x + 1, basin.z + 27],
        [basin.x - 18, basin.z + 23],
        [basin.x - 27, basin.z + 11],
        [basin.x - 28, basin.z - 6],
        [basin.x - 24, basin.z - 18],
      ])
    : "M 0 0 Z";

  // Smooth curved highway network (quadratic midpoint sweep per road segment)
  const roadCasing: string[] = [];
  const roadSurface: string[] = [];
  for (let idx = 0; idx < valley.roads.length; idx++) {
    const { from, to } = valley.roads[idx]!;
    const dx = to.x - from.x;
    const dz = to.z - from.z;
    const len = detHypot(dx, dz);
    if (len < 1e-3) continue;
    const nx = -dz / len;
    const nz = dx / len;
    const bend = (idx % 2 === 0 ? 1 : -1) * Math.min(16, len * 0.08);
    const mx = (from.x + to.x) * 0.5 + nx * bend;
    const mz = (from.z + to.z) * 0.5 + nz * bend;
    const qPts: [number, number][] = [];
    const steps = 6;
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const omt = 1 - t;
      qPts.push([
        omt * omt * from.x + 2 * omt * t * mx + t * t * to.x,
        omt * omt * from.z + 2 * omt * t * mz + t * t * to.z,
      ]);
    }
    roadCasing.push(smoothPolylineRibbon(qPts, 4.1));
    roadSurface.push(smoothPolylineRibbon(qPts, 2.0));
  }

  // Varied per-POI architectural footprints & compound pads
  const pads: string[] = [];
  const buildings: string[] = [];
  for (const site of valley.districts) {
    const x = site.x;
    const z = site.z;
    switch (site.id) {
      case "airfield":
        pads.push(chamferRectPath(x, z, 40, 22, 7));
        // Runway strip + twin angled hangars + control tower
        buildings.push(rectPath(x - 36, z + 5, x + 36, z + 14));
        buildings.push(rotatedRectPath(x - 16, z - 8, 10, 6, -0.14));
        buildings.push(rotatedRectPath(x + 10, z - 8, 10, 6, -0.14));
        buildings.push(regularPolyPath(x + 28, z - 8, 4.5, 8));
        break;
      case "tank-farm":
        pads.push(chamferRectPath(x, z, 28, 24, 6));
        // 6 circular storage tanks + pipeline manifold bar
        for (const [ox, oz] of [
          [-15, -10],
          [0, -10],
          [15, -10],
          [-15, 7],
          [0, 7],
          [15, 7],
        ] as const) {
          buildings.push(regularPolyPath(x + ox, z + oz, 5.2, 10));
        }
        buildings.push(rectPath(x - 18, z - 2.5, x + 18, z + 0.5));
        break;
      case "solar-field":
        pads.push(chamferRectPath(x, z, 28, 24, 6));
        // Diagonal solar collector arrays + substation block
        for (const rowZ of [-12, -2, 8]) {
          for (const colX of [-16, 0, 16]) {
            buildings.push(rotatedRectPath(x + colX, z + rowZ, 6.2, 2.4, -0.28));
          }
        }
        buildings.push(rectPath(x - 8, z + 14, x + 8, z + 20));
        break;
      case "basin":
        pads.push(chamferRectPath(x, z - 22, 26, 7, 3));
        // Hydro dam spillway + twin lakeside piers + turbine hall
        buildings.push(rectPath(x - 22, z - 26, x + 22, z - 20));
        buildings.push(rectPath(x - 12, z - 20, x - 8, z - 9));
        buildings.push(rectPath(x + 8, z - 20, x + 12, z - 9));
        buildings.push(rotatedRectPath(x + 25, z + 10, 8, 5, 0.35));
        break;
      case "rail-yard":
        pads.push(chamferRectPath(x, z, 36, 22, 6));
        // Parallel rail tracks + 3 staggered freight bays
        buildings.push(rectPath(x - 32, z - 12, x + 32, z - 9.5));
        buildings.push(rectPath(x - 32, z + 9.5, x + 32, z + 12));
        buildings.push(rectPath(x - 22, z - 6, x - 6, z + 5));
        buildings.push(rectPath(x - 2, z - 5, x + 12, z + 6));
        buildings.push(rectPath(x + 16, z - 6, x + 28, z + 4));
        break;
      case "relay":
        pads.push(regularPolyPath(x, z, 24, 8));
        // Octagonal comms hub + twin angled array wings
        buildings.push(regularPolyPath(x, z, 8.5, 8));
        buildings.push(rotatedRectPath(x - 15, z - 8, 7, 4, 0.55));
        buildings.push(rotatedRectPath(x + 15, z + 8, 7, 4, 0.55));
        break;
      case "clinic":
        pads.push(chamferRectPath(x, z, 26, 22, 6));
        // Cross-wing medical facility + helipad octagon
        buildings.push(rectPath(x - 14, z - 4.5, x + 14, z + 4.5));
        buildings.push(rectPath(x - 4.5, z - 14, x + 4.5, z + 14));
        buildings.push(regularPolyPath(x + 16, z - 12, 5.5, 8));
        break;
      case "sawmill":
        pads.push(chamferRectPath(x, z, 28, 22, 6));
        buildings.push(rotatedRectPath(x - 6, z - 4, 15, 6.5, 0.18));
        buildings.push(rotatedRectPath(x + 12, z + 9, 9, 5, -0.35));
        buildings.push(regularPolyPath(x - 18, z + 10, 4.8, 10));
        break;
      case "north-array":
        pads.push(chamferRectPath(x, z, 26, 22, 6));
        buildings.push(rectPath(x - 16, z - 9, x + 4, z + 2));
        buildings.push(rotatedRectPath(x + 12, z - 6, 7, 6, 0.4));
        buildings.push(rectPath(x - 10, z + 7, x + 14, z + 14));
        break;
      default:
        // Depot & any future district
        pads.push(chamferRectPath(x, z, 26, 21, 6));
        buildings.push(rotatedRectPath(x - 8, z - 5, 11, 5.5, -0.22));
        buildings.push(rotatedRectPath(x + 11, z + 6, 9, 5, 0.28));
        buildings.push(rectPath(x - 18, z + 6, x - 6, z + 13));
        break;
    }
  }
  for (const outpost of valley.outposts) {
    buildings.push(chamferRectPath(outpost.x, outpost.z, 5.5, 4.5, 1.5));
  }

  return {
    lowBandPaths,
    midBandPaths,
    highBandPaths,
    ridgeBandPaths,
    contourLines,
    riverPath,
    basinPath,
    roadCasingPaths: chunkPathSegments(roadCasing, 180),
    roadSurfacePaths: chunkPathSegments(roadSurface, 180),
    stationPadsPaths: chunkPathSegments(pads, 180),
    stationFootprintsPaths: chunkPathSegments(buildings, 180),
  };
}

const HOT_ZONE_FRAME_PATH =
  "M -26 -19 L -14 -19 L -14 -16 L -23 -16 L -23 -8 L -26 -8 Z " +
  "M 14 -19 L 26 -19 L 26 -8 L 23 -8 L 23 -16 L 14 -16 Z " +
  "M -26 8 L -23 8 L -23 16 L -14 16 L -14 19 L -26 19 Z " +
  "M 23 8 L 26 8 L 26 19 L 14 19 L 14 16 L 23 16 Z";

function buildMapCanvas(
  options: RoyaleTacticalMapOptions,
  getSample: () => TacticalMapSample,
  size: () => number,
  fullMap: boolean,
): UiNode {
  const { world, tables, match, prompts, commands, localPing } = options;
  const ui = useUi();
  const districts = tables.all(sites);
  const geom = buildValleyMapGeometry(tables);

  const prefix = fullMap ? "tactical" : "minimap";
  const terrainLayers: UiNode[] = [
    ...geom.lowBandPaths.map((d, i) =>
      overlayVector(0xff253220, { kind: "path", d }, `${prefix}-band-low-${i}`),
    ),
    ...geom.midBandPaths.map((d, i) =>
      overlayVector(0xff2e3b28, { kind: "path", d }, `${prefix}-band-mid-${i}`),
    ),
    ...geom.highBandPaths.map((d, i) =>
      overlayVector(0xff635036, { kind: "path", d }, `${prefix}-band-high-${i}`),
    ),
    ...geom.ridgeBandPaths.map((d, i) =>
      overlayVector(0xff8c6d48, { kind: "path", d }, `${prefix}-band-ridge-${i}`),
    ),
    ...geom.contourLines.map((batch, i) =>
      Vector({
        position: "absolute",
        left: 0,
        top: 0,
        width: 0,
        height: 0,
        color: batch.color,
        strokeWidth: batch.width,
        shape: { kind: "path", d: batch.path },
        source: `${prefix}-contour-iso-${i}`,
      }),
    ),
    overlayVector(0xd41e6d7e, { kind: "path", d: geom.riverPath }, `${prefix}-river`),
    overlayVector(0xff237888, { kind: "path", d: geom.basinPath }, `${prefix}-basin`),
    ...geom.roadCasingPaths.map((d, i) =>
      overlayVector(0xb81a1815, { kind: "path", d }, `${prefix}-roads-casing-${i}`),
    ),
    ...geom.roadSurfacePaths.map((d, i) =>
      overlayVector(0xd88e806e, { kind: "path", d }, `${prefix}-roads-${i}`),
    ),
    ...geom.stationPadsPaths.map((d, i) =>
      overlayVector(0x8c474d54, { kind: "path", d }, `${prefix}-station-pads-${i}`),
    ),
    ...geom.stationFootprintsPaths.map((d, i) =>
      overlayVector(0xff9aa4ad, { kind: "path", d }, `${prefix}-stations-${i}`),
    ),
  ];
  const hotZoneHighlight = overlayVector(
    0xffffd04a,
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
            color: () => (isHot() ? gold : "#e8f2fa"),
            textOutline: { color: "#050c12eb", width: 1.4 },
            hit: "ignoreAll",
          }),
        };
      });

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
    color: fullMap ? 0x5aa82c22 : 0x58d4521c,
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
    color: fullMap ? 0xffff5436 : 0xffff7a2e,
    shape: () => {
      const r = Math.max(0, currentRadiusPx());
      return {
        kind: "arc",
        cx: 0,
        cy: 0,
        inner: r,
        outer: Math.max(1.5, r + (fullMap ? 2.4 : 1.8)),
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
    color: 0xf6ffffff,
    dash: fullMap ? [8, 5] : undefined,
    shape: () => {
      const r = Math.max(0, previewRadiusPx());
      return {
        kind: "arc",
        cx: 0,
        cy: 0,
        inner: r,
        outer: Math.max(1, r + (fullMap ? 2 : 1.5)),
        start: 0,
        sweep: previewVisibleSweep,
      };
    },
    source: fullMap ? "tactical-preview-ring" : "minimap-preview-ring",
  });

  const carrierRouteBar = overlayVector(
    0xd857e2ff,
    { kind: "path", d: UNIT_LINE_PATH },
    fullMap ? "tactical-carrier-line" : "minimap-carrier-line",
  );
  const carrierShipNode = overlayVector(
    0xfff6c644,
    { kind: "path", d: CARRIER_SHIP_PATH },
    fullMap ? "tactical-carrier-ship" : "minimap-carrier-ship",
  );
  const bearingLineNode = overlayVector(
    0x90ffffff,
    { kind: "path", d: UNIT_LINE_PATH },
    fullMap ? "tactical-bearing-line" : "minimap-bearing-line",
  );
  const bearingArrowNode = overlayVector(
    0xfff6c644,
    { kind: "path", d: BEARING_ARROW_PATH },
    fullMap ? "tactical-bearing-arrow" : "minimap-bearing-arrow",
  );
  const fovConeNode = overlayVector(
    0x34ffffff,
    { kind: "path", d: FOV_CONE_PATH },
    fullMap ? "tactical-fov-cone" : "minimap-fov-cone",
  );
  const selfMarker = overlayVector(
    0xfff6c644,
    { kind: "path", d: fullMap ? LARGE_CHEVRON_PATH : CHEVRON_PATH },
    fullMap ? "tactical-self" : "minimap-self",
  );
  const partnerMarker = overlayVector(
    0xff57e2ff,
    { kind: "path", d: fullMap ? LARGE_CHEVRON_PATH : CHEVRON_PATH },
    fullMap ? "tactical-partner" : "minimap-partner",
  );
  const pingMarkerNode = overlayVector(
    0xffffd04a,
    { kind: "path", d: PING_DIAMOND_PATH },
    fullMap ? "tactical-ping" : "minimap-ping",
  );

  const gridNode = fullMap
    ? Vector({
        position: "absolute",
        inset: 0,
        color: 0x26b2d8e8,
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
  const fovTf = createPlacedTransform();
  const selfTf = createPlacedTransform();
  const partnerTf = createPlacedTransform();
  const pingTf = createPlacedTransform();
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

      const worldOriginX = w / 2 - centerX * u;
      const worldOriginY = w / 2 - centerZ * u;
      for (let i = 0; i < terrainLayers.length; i++) {
        placeTransform(terrainLayers[i]!, terrainTfs[i]!, worldOriginX, worldOriginY, 0, u);
      }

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

      const curR = Math.max(0, sample.currentRing.radius * u);
      if (Math.abs(curR - lastCurR) > 0.1) {
        lastCurR = curR;
        currentRadiusPx.set(curR);
      }
      const sx = toX(sample.currentRing.centerX);
      const sy = toY(sample.currentRing.centerZ);
      placeTransform(stormFill, stormFillTf, sx, sy);
      placeTransform(stormRim, stormRimTf, sx, sy);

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

      const selfEntry = sample.squadMarkers.find((m) => m.isSelf);
      const partnerEntry = sample.squadMarkers.find((m) => !m.isSelf);
      if (selfEntry) {
        setConcealed(selfMarker, false);
        setConcealed(fovConeNode, false);
        const sxPx = toX(selfEntry.x);
        const syPx = toY(selfEntry.z);
        placeTransform(selfMarker, selfTf, sxPx, syPx, -Math.PI / 2 - selfEntry.yaw);
        placeTransform(fovConeNode, fovTf, sxPx, syPx, -selfEntry.yaw);
      } else {
        setConcealed(selfMarker, true);
        setConcealed(fovConeNode, true);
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

      const ping = localPing?.();
      if (ping) {
        setConcealed(pingMarkerNode, false);
        placeTransform(pingMarkerNode, pingTf, toX(ping.x), toY(ping.z));
      } else {
        setConcealed(pingMarkerNode, true);
      }
    }),
  );

  return Box(
    {
      width: size,
      height: size,
      overflow: "hidden",
      radius: 0,
      background: "#202b1b",
      borderWidth: 1.5,
      borderColor: "#ffffff44",
      hit: fullMap ? "auto" : "ignoreAll",
      ...(fullMap &&
        commands?.placePing && {
          onPointerDown: (e: UiPointerEvent) => {
            const p = e.local();
            const w = size();
            if (!(w > 0)) return;
            const wx = (p.x / w - 0.5) * VALLEY_SIZE;
            const wz = (p.y / w - 0.5) * VALLEY_SIZE;
            const wy = valleyMap(tables).elevation(wx, wz);
            commands.placePing?.({ x: wx, y: wy, z: wz }, prompts.label("PING", "标记"));
          },
        }),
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
      fovConeNode,
      ...minimapPoiNodes.map((entry) => entry.node),
      pingMarkerNode,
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
 * Topographic Royale Minimap + Toggleable 512 m Full-Valley Tactical Map, reading from one
 * committed simulation sample across carrier flight, skydive, ground combat, and spectator mode.
 */
export function royaleTacticalMap(options: RoyaleTacticalMapOptions): UiChild {
  const { app, world, tables, match, actor, step, prompts, panels, cues, commands } = options;
  const { label, touch, pad } = prompts;
  const ui = useUi();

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

  const minimapWidget = Column(
    {
      position: "absolute",
      left: () => ui.viewport().safeArea.left + 14,
      top: () => ui.viewport().safeArea.top + 14,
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
        [
          buildMapCanvas(options, currentSample, () => MINIMAP_SIZE, false),
          // Crisp borderless North tick over map top
          Text("N", {
            position: "absolute",
            left: MINIMAP_SIZE / 2 - 6,
            top: 3,
            width: 12,
            textAlign: "center",
            fontSize: 9,
            fontWeight: "bold",
            color: gold,
            textShadow: { color: "#000000dd", x: 0, y: 1 },
            textWrap: "none",
            hit: "ignoreAll",
          }),
        ],
      ),
      // Bare Ring emblem + bold tabular timer directly underneath (zero box around timer!)
      Column({ width: MINIMAP_SIZE, gap: 2, align: "start", hit: "ignoreAll" }, [
        Row({ gap: 8, align: "center" }, [
          ringIconNode(
            () => hud.round,
            () =>
              hud.exposed
                ? 0xffe8442a
                : hud.phase === "closing"
                  ? 0xffff7a2e
                  : hud.phase === "final"
                    ? 0xffff4e56
                    : 0xffe86028,
          ),
          Show(
            () => hud.phase === "waiting" || hud.phase === "closing",
            () =>
              Text(() => clock(hud.remainingSec), {
                width: 64,
                fontSize: 18,
                fontWeight: "bold",
                tabularNumbers: true,
                color: () => (hud.exposed ? crimson : textPrimary),
                textShadow: { color: "#000000d8", x: 0, y: 1 },
                textWrap: "none",
              }),
            () =>
              Text(ringStatusText, {
                width: 136,
                fontSize: 12,
                fontWeight: "bold",
                color: () => (hud.exposed ? crimson : textPrimary),
                textShadow: { color: "#000000d8", x: 0, y: 1 },
                textWrap: "none",
              }),
          ),
        ]),
        Show(
          () => hud.exposed || (hud.outsideNext && hud.phase !== "pending"),
          () =>
            Text(
              () =>
                hud.exposed
                  ? label("IN STORM", "圈外受伤")
                  : label(`${hud.distanceToSafe} m to safe`, `距安全区 ${hud.distanceToSafe} 米`),
              {
                width: MINIMAP_SIZE,
                fontSize: 11,
                fontWeight: "bold",
                tabularNumbers: true,
                color: () => (hud.exposed ? crimson : "#f4f7fb"),
                textShadow: { color: "#000000d8", x: 0, y: 1 },
                textWrap: "none",
                textOverflow: "ellipsis",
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
                width: MINIMAP_SIZE,
                fontSize: 11,
                fontWeight: "bold",
                color: gold,
                tabularNumbers: true,
                textShadow: { color: "#000000d8", x: 0, y: 1 },
                textWrap: "none",
                textOverflow: "ellipsis",
              },
            ),
        ),
      ]),
    ],
  );

  const fullMapOverlay = Show(
    () => panels.panel() === "map",
    () => {
      const bounds = () => safeBounds(ui.viewport(), 14);
      const mapDim = () => Math.max(240, Math.min(bounds().height - 24, bounds().width - 280));
      const fade = { opacity: 0, transition: "fast" as const };
      const mapShortcuts: FocusShortcuts = {
        closeMap: {
          keys: ["KeyM"],
          gamepadButtons: [12],
          navigation: true,
          onPress: () => panels.close(),
        },
      };
      const KEY_W = 236;
      const KEY_H = 332;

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
          backdropBlur: 12,
          backdropFallback: "#050910dd",
          background: {
            kind: "linear",
            angle: 180,
            stops: [
              { at: 0, color: "#060a10d4" },
              { at: 1, color: "#080e16e6" },
            ],
          },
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
              gap: 20,
              align: "center",
              justify: "center",
            },
            [
              buildMapCanvas(options, currentSample, mapDim, true),
              // Right-docked chamfered MAP FEATURES panel (obsidian glass + subtle specular bevel)
              Box(
                {
                  width: KEY_W,
                  height: KEY_H,
                },
                [
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0xe60c121b,
                    shape: { kind: "path", d: chamferFramePath(KEY_W, KEY_H, 14) },
                    source: "tactical-features-bg",
                  }),
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0x28ffffff,
                    strokeWidth: 1,
                    shape: { kind: "path", d: chamferFramePath(KEY_W, KEY_H, 14) },
                    source: "tactical-features-bevel",
                  }),
                  Column(
                    {
                      width: "100%",
                      height: "100%",
                      padding: 16,
                      gap: 10,
                      justify: "between",
                    },
                    [
                      Column({ gap: 8, width: "100%" }, [
                        Row({ width: "100%", justify: "between", align: "center" }, [
                          Text(label("MAP FEATURES", "地图图例"), {
                            fontSize: 13,
                            fontWeight: "bold",
                            italic: true,
                            letterSpacing: 1.4,
                            color: textPrimary,
                            textWrap: "none",
                          }),
                          Text(label("512m", "512米"), {
                            fontSize: 10,
                            fontWeight: "bold",
                            tabularNumbers: true,
                            color: textMuted,
                            textWrap: "none",
                          }),
                        ]),
                        Box({ width: "100%", height: 1, background: "#ffffff1e" }),
                        Row({ width: "100%", justify: "between", align: "center" }, [
                          Row({ gap: 6, align: "center" }, [
                            ringIconNode(
                              () => hud.round,
                              () => (hud.exposed ? 0xffe8442a : 0xffe86028),
                            ),
                            Text(ringStatusText, {
                              fontSize: 11,
                              fontWeight: "bold",
                              color: () => (hud.exposed ? crimson : amber),
                              textWrap: "none",
                            }),
                          ]),
                          Show(
                            () => hud.phase === "waiting" || hud.phase === "closing",
                            () =>
                              Text(() => clock(hud.remainingSec), {
                                fontSize: 18,
                                fontWeight: "bold",
                                tabularNumbers: true,
                                color: textPrimary,
                                textWrap: "none",
                              }),
                          ),
                        ]),
                        Text(
                          () =>
                            hud.outsideNext
                              ? label(
                                  `${hud.distanceToSafe} m to next ring`,
                                  `距下一安全区 ${hud.distanceToSafe} 米`,
                                )
                              : label("Inside next safe zone", "位于下一安全区内"),
                          {
                            fontSize: 11,
                            fontWeight: "bold",
                            tabularNumbers: true,
                            color: () => (hud.outsideNext ? gold : lime),
                          },
                        ),
                        Box({ width: "100%", height: 1, background: "#ffffff16" }),
                        Column({ gap: 7, width: "100%" }, [
                          Row({ gap: 8, align: "center" }, [
                            Box({ width: 10, height: 10, background: "#f4f7fb" }),
                            Text(label("Next Safe Zone · Dashed", "下一安全区（白虚线）"), {
                              fontSize: 11,
                              color: textPrimary,
                            }),
                          ]),
                          Row({ gap: 8, align: "center" }, [
                            Box({ width: 10, height: 10, background: "#ff5436" }),
                            Text(label("Ring Hazard Zone", "高危毒圈区域"), {
                              fontSize: 11,
                              color: "#ffb4a2",
                            }),
                          ]),
                          Row({ gap: 8, align: "center" }, [
                            Box({ width: 10, height: 10, background: gold }),
                            Text(label("Hot Zone · High Tier Loot", "高物资战区 · 标点"), {
                              fontSize: 11,
                              color: gold,
                            }),
                          ]),
                          Row({ gap: 8, align: "center" }, [
                            Box({ width: 10, height: 10, background: ice }),
                            Text(label("Squad · Dropship Route", "队友 · 运输机航线"), {
                              fontSize: 11,
                              color: ice,
                            }),
                          ]),
                        ]),
                      ]),
                      Row({ gap: 8, width: "100%", align: "center" }, [
                        Box(
                          {
                            role: "button",
                            focusable: true,
                            autoFocus: true,
                            label: () => label("Close Tactical Map", "关闭战术地图"),
                            grow: 1,
                            height: 36,
                            align: "center",
                            justify: "center",
                            hoverStyle: { scale: 1.02 },
                            focusStyle: { outlineWidth: 2, outlineColor: "#ffffff" },
                            onPress: () => panels.close(),
                          },
                          [
                            Vector({
                              position: "absolute",
                              left: 0,
                              top: 0,
                              width: 0,
                              height: 0,
                              color: 0xe81a2433,
                              shape: { kind: "path", d: slantedPlatePath(136, 36, 8) },
                              source: "tactical-close-bg",
                            }),
                            Row({ gap: 6, align: "center" }, [
                              Show(
                                () => !touch(),
                                () => mapKeycapBadge(() => (pad() ? padButton(prompts, 1) : "M")),
                              ),
                              Text(() => label("CLOSE", "关闭"), {
                                fontSize: 11,
                                fontWeight: "bold",
                                letterSpacing: 0.9,
                                color: textPrimary,
                                textWrap: "none",
                              }),
                            ]),
                          ],
                        ),
                        Show(
                          () => Boolean(options.localPing?.()) && Boolean(commands?.clearPing),
                          () =>
                            Row(
                              {
                                role: "button",
                                focusable: true,
                                label: () => label("Clear Ping", "清除标点"),
                                height: 36,
                                paddingX: 10,
                                align: "center",
                                justify: "center",
                                background: "#1a170de8",
                                borderWidth: 1,
                                borderColor: "#f6c64455",
                                hoverStyle: { borderColor: gold },
                                onPress: () => commands?.clearPing?.(),
                              },
                              Text(label("CLEAR", "清除"), {
                                fontSize: 11,
                                fontWeight: "bold",
                                color: gold,
                                textWrap: "none",
                              }),
                            ),
                        ),
                      ]),
                    ],
                  ),
                ],
              ),
            ],
          ),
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
