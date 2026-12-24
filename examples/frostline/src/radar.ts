import { sites } from "@project/tables";
import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { readInput } from "@takten/input";
import { detAtan2, detCos, detHypot, detSin, type Vec3 } from "@takten/math";
import { Physics3D } from "@takten/physics3d";
import type { PlatformApi } from "@takten/platform";
import { MeshWriter, projectUnclipped3D } from "@takten/render";
import { Tables } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import {
  Box,
  Drawing,
  Image,
  Text,
  Vector,
  computed,
  on,
  onCleanup,
  poll,
  pollStore,
  signal,
  useUi,
  watch,
  type HudPath,
  type Reactive,
  type Ui,
  type UiNode,
} from "@takten/ui";
import { blastRadius, releaseTick, trajectory } from "./grenades";
import { controls } from "./input";
import type { Prompts } from "./menus";
import {
  Shot,
  duration,
  foreshortening,
  isGun,
  mapSize,
  pitch,
  viewHeight,
  weapons,
  type Fighter,
  type Match,
} from "./state";

const full = 2 * Math.PI;
const dark = 0x041124eb;
const white = 0xfffffff9;
const blipLifetime = 1.8;
const maxBlips = 20;

interface GunfireBlip {
  readonly x: number;
  readonly z: number;
  readonly at: number;
}

interface RadarContext {
  readonly app: App;
  readonly player: EntityId;
  readonly blips: GunfireBlip[];
  readonly version: ReturnType<typeof signal<number>>;
}

const radarContexts = new WeakMap<Ui, RadarContext>();

export function bindRadarContext(app: App, player: EntityId): () => void {
  const ui = useUi();
  const blips: GunfireBlip[] = [];
  const version = signal(0);
  const ctx: RadarContext = { app, player, blips, version };
  radarContexts.set(ui, ctx);
  const stopShots = app.onceEvent(
    Shot,
    (event) => event.owner * 16 + event.pellet,
    (event) => {
      if (event.owner === player || event.pellet !== 0) return;
      const now = ui.time;
      blips.push({ x: event.x, z: event.z, at: now });
      if (blips.length > maxBlips) blips.shift();
      version.set(version.peek() + 1);
    },
  );
  const stopSeek = app.onTimelineSeek(() => {
    if (blips.length === 0) return;
    blips.length = 0;
    version.set(version.peek() + 1);
  });
  let tick = 0;
  const stopPrune = ui.onFrame(() => {
    if (blips.length === 0) return;
    const cutoff = ui.time - blipLifetime;
    let expired = 0;
    while (expired < blips.length && blips[expired]!.at < cutoff) expired++;
    if (expired > 0) {
      blips.splice(0, expired);
      version.set(version.peek() + 1);
    } else if (++tick % 3 === 0) {
      version.set(version.peek() + 1);
    }
  });
  return () => {
    stopShots();
    stopSeek();
    stopPrune();
    if (radarContexts.get(ui) === ctx) radarContexts.delete(ui);
  };
}

function arc(
  mesh: MeshWriter,
  x: number,
  y: number,
  r: number,
  thickness: number,
  color: number,
  part = 1,
  aspect = 1,
  segments = 64,
) {
  const count = Math.max(1, Math.ceil(segments * part));
  for (let i = 0; i <= count; i++) {
    const a = (i * part * full) / count;
    const dx = detSin(a),
      dy = -detCos(a) * aspect;
    const v = mesh.vertex(x + r * dx, y + r * dy, 0, 0, color);
    mesh.vertex(x + (r + thickness) * dx, y + (r + thickness) * dy, 0, 0, color);
    if (i) mesh.quad(v - 2, v - 1, v + 1, v);
  }
}

const headings = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;

export function compass(match: Match) {
  const ui = useUi();
  const liveDegrees = () => (match.heading * 360) / full;
  const targetDegrees = computed(() => (match.turnTo * 360) / full);
  const degreeText = computed(
    () => String(((Math.round(targetDegrees()) % 360) + 360) % 360).padStart(3, "0") + "°",
  );
  const centerOctant = computed(() => Math.round(targetDegrees() / 45));
  const width = computed(() => Math.max(116, Math.min(400, ui.viewport().width - 520)));
  const tickPitch = computed(() => Math.min(2.7, width() / 105));
  let strip: UiNode | undefined;
  watch(
    on(
      targetDegrees,
      (now, before) => {
        if (!strip || before === undefined || now === before) return;
        const delta = now - before;
        strip.animate({ x: [delta * tickPitch(), 0] }, { duration: 0.25, ease: "quadOut" });
      },
      { defer: true },
    ),
  );
  // North stays fixed on the map. The tape follows the top of the screen,
  // including the intermediate headings of a camera turn.
  return Box(
    {
      position: "absolute",
      left: () => (ui.viewport().width - width()) / 2,
      top: () => ui.viewport().safeArea.top + 9,
      width,
      height: 55,
      align: "center",
      hit: "ignoreAll",
      overflow: "hidden",
    },
    [
      Text(degreeText, {
        width: 48,
        textAlign: "center",
        textWrap: "none",
        fontWeight: "bold",
        fontSize: 15,
        tabularNumbers: true,
        color: "#ffffff",
      }),
      Drawing({
        position: "absolute",
        top: 20,
        left: 0,
        width,
        height: 13,
        draw(w) {
          const mesh = new MeshWriter();
          const current = liveDegrees();
          const p = tickPitch();
          const point = (x: number, y: number, color: number) => mesh.vertex(x, y, 0, 0, color);
          for (
            let angle = Math.ceil((current - w / (2 * p)) / 5) * 5;
            angle < current + w / (2 * p);
            angle += 5
          ) {
            const x = w / 2 + (angle - current) * p;
            const h = angle % 45 === 0 ? 10 : angle % 15 === 0 ? 7 : 4;
            const opacity = Math.min(1, Math.min(x, w - x) / 22);
            for (const edge of [true, false]) {
              const color = (edge ? 0x02122900 : 0xffffff00) + Math.round(225 * opacity);
              const d = edge ? 1.6 : 0.7;
              const y = edge ? 0 : 1;
              mesh.quad(
                point(x - d, y, color),
                point(x + d, y, color),
                point(x + d, h + 2 - y, color),
                point(x - d, h + 2 - y, color),
              );
            }
          }
          // Storm safe-zone bearing pip & nearby gunfire threat ticks on the compass tape.
          const ctx = radarContexts.get(ui);
          if (ctx) {
            ctx.version();
            const px = ctx.app.world.getField(ctx.player, Transform3D, "x");
            const pz = ctx.app.world.getField(ctx.player, Transform3D, "z");
            const deltaDeg = (targetX: number, targetZ: number) => {
              const bearing = (detAtan2(targetX - px, -(targetZ - pz)) * 360) / full;
              let diff = ((((bearing - current) % 360) + 540) % 360) - 180;
              if (diff < -180) diff += 360;
              return diff;
            };
            if (match.nextRadius > 0) {
              const dist = detHypot(match.nextX - px, match.nextZ - pz);
              if (dist > match.nextRadius + 1) {
                const diff = deltaDeg(match.nextX, match.nextZ);
                const sx = w / 2 + diff * p;
                if (sx > 8 && sx < w - 8) {
                  const tint = match.ring === "closing" ? 0xffd07cff : 0x72ecffff;
                  mesh.triangle(
                    point(sx - 4.5, 12, dark),
                    point(sx + 4.5, 12, dark),
                    point(sx, 3, dark),
                  );
                  mesh.triangle(
                    point(sx - 3, 11, tint),
                    point(sx + 3, 11, tint),
                    point(sx, 5, tint),
                  );
                }
              }
            }
            const now = ui.time;
            for (const blip of ctx.blips) {
              const age = now - blip.at;
              if (age < 0 || age > blipLifetime) continue;
              if (detHypot(blip.x - px, blip.z - pz) > 42) continue;
              const diff = deltaDeg(blip.x, blip.z);
              const bx = w / 2 + diff * p;
              if (bx <= 6 || bx >= w - 6) continue;
              const alpha = Math.round(235 * (1 - age / blipLifetime));
              const color = (0xff563400 + alpha) >>> 0;
              mesh.quad(
                point(bx - 1.5, 1, color),
                point(bx + 1.5, 1, color),
                point(bx + 1.5, 11, color),
                point(bx - 1.5, 11, color),
              );
            }
          }
          const x = w / 2;
          mesh.triangle(point(x - 6, 0, dark), point(x + 6, 0, dark), point(x, 10, dark));
          mesh.triangle(
            point(x - 4, 1, 0xd4fa38ff),
            point(x + 4, 1, 0xd4fa38ff),
            point(x, 8, 0xd4fa38ff),
          );
          return mesh.build();
        },
      }),
      Box(
        {
          position: "absolute",
          top: 33,
          left: 0,
          width,
          height: 22,
          hit: "ignoreAll",
          ref: (node) => {
            strip = node;
          },
        },
        [-3, -2, -1, 0, 1, 2, 3].map((offset) => {
          const octant = computed(() => centerOctant() + offset);
          const labelText = computed(() => headings[((octant() % 8) + 8) % 8]!);
          const relX = computed(() => (45 * octant() - targetDegrees()) * tickPitch());
          const paintX = computed(() => width() / 2 + relX() - 15);
          const opacity = computed(() =>
            Math.min(1, Math.max(0, (width() / 2 - Math.abs(relX()) - 6) / 16)),
          );
          const color = computed(() => (Math.abs(relX()) < 16 ? "#e1ff5a" : "#edfaff"));
          return Text(labelText, {
            position: "absolute",
            top: 0,
            left: 0,
            x: paintX,
            width: 30,
            textAlign: "center",
            fontSize: 13,
            fontWeight: "bold",
            opacity,
            opacityMode: "cascade",
            color,
          });
        }),
      ),
    ],
  );
}

// One 40 m cell corresponds to the scale drawn beside the chart.
export const gridCells = 8;
function surveyGrid() {
  return Drawing({
    position: "absolute",
    inset: 0,
    color: "#ffffff",
    draw(width) {
      const mesh = new MeshWriter();
      const cell = width / gridCells;
      function stroke(x: number, y: number, w: number, h: number, color: number) {
        const v = (dx: number, dy: number) => mesh.vertex(x + dx, y + dy, 0, 0, color);
        mesh.quad(v(0, 0), v(w, 0), v(w, h), v(0, h));
      }
      for (let i = 1; i < gridCells; i++) {
        const x = i * cell;
        stroke(x - 0.5, 0, 1, width, 0xcceeff28);
        stroke(0, x - 0.5, width, 1, 0xcceeff28);
        for (let j = 1; j < gridCells; j++) {
          const y = j * cell;
          stroke(x - 3.5, y - 0.6, 7, 1.2, 0xe1f6ff74);
          stroke(x - 0.6, y - 3.5, 1.2, 7, 0xe1f6ff74);
        }
      }
      return mesh.build();
    },
  });
}

function chevronPath(scale: number): string {
  const tipX = scale;
  const backX = -0.75 * scale;
  const wingY = 0.8 * scale;
  const notchX = -0.36 * scale;
  return `M ${tipX} 0 L ${backX} ${wingY} L ${notchX} 0 L ${backX} ${-wingY} Z`;
}

function placeOffset(
  node: UiNode,
  state: { x: number; y: number; rotate: number },
  x: number,
  y: number,
  rotate = 0,
): void {
  if (
    Math.abs(x - state.x) < 0.05 &&
    Math.abs(y - state.y) < 0.05 &&
    (rotate === 0 ? state.rotate === 0 : Math.abs(rotate - state.rotate) < 1e-3)
  ) {
    return;
  }
  state.x = x;
  state.y = y;
  state.rotate = rotate;
  node.animate({ x, y, rotate }, "none");
}

function overlayVector(color: number, shape: Reactive<HudPath>): UiNode {
  return Vector({ position: "absolute", left: 0, top: 0, width: 0, height: 0, color, shape });
}

function ringShape(
  inner: () => number,
  thickness: () => number,
  sweep: number | (() => number) = full,
) {
  return () => {
    const r = Math.max(0, inner());
    return {
      kind: "arc" as const,
      cx: 0,
      cy: 0,
      inner: r,
      outer: Math.max(0.5, r + thickness()),
      start: 0,
      sweep,
    };
  };
}

export function radar(
  app: App,
  player: EntityId,
  match: Match,
  hero: Fighter,
  size: () => number,
  label?: Prompts["label"],
) {
  const ui = useUi();
  const pose = label
    ? pollStore(() => ({
        x: app.world.getField(player, Transform3D, "x"),
        z: app.world.getField(player, Transform3D, "z"),
      }))
    : undefined;
  const span = label ? mapSize : 64;
  const districts = label ? app.get(Tables).all(sites) : [];
  const limit = (mapSize - span) / 2;
  const center = (value: number) => Math.max(-limit, Math.min(limit, value));
  const chart = () => (size() * mapSize) / span;
  const offset = (value: number) => (size() - chart()) / 2 - (center(value) * size()) / span;
  const scaleU = () => size() / span;
  const exterior = () => mapSize * scaleU() * 2;
  const nextActive = () => (match.nextRadius > 0 ? full : 0);

  const mapImage = Image({
    src: "sector.jpg",
    position: "absolute",
    width: chart,
    height: chart,
    left: 0,
    top: 0,
    transition: "none",
  });
  const futureStormShade = label
    ? overlayVector(
        0x541a0b33,
        ringShape(() => match.nextRadius * scaleU(), exterior, nextActive),
      )
    : undefined;
  const stormFill = overlayVector(
    0xac8e32d4,
    ringShape(() => match.radius * scaleU(), exterior),
  );
  const stormRim = overlayVector(
    0xffebadff,
    ringShape(
      () => match.radius * scaleU(),
      () => 1.9,
    ),
  );
  const nextRing = overlayVector(
    0xf9ffffff,
    ringShape(
      () => match.nextRadius * scaleU(),
      () => (label ? 2 : 1.3),
      nextActive,
    ),
  );
  const playerHaloFill = label
    ? overlayVector(0x92081527, {
        kind: "arc",
        cx: 0,
        cy: 0,
        inner: 0,
        outer: 16,
        start: 0,
        sweep: full,
      })
    : undefined;
  const playerHaloRim = label
    ? overlayVector(0x9fd4fa38, {
        kind: "arc",
        cx: 0,
        cy: 0,
        inner: 16,
        outer: 17,
        start: 0,
        sweep: full,
      })
    : undefined;
  const playerOutline = overlayVector(0xeb041124, {
    kind: "path",
    d: chevronPath(label ? 14 : 11),
  });
  const playerMarker = overlayVector(0xffe4ff2d, { kind: "path", d: chevronPath(label ? 11 : 8) });

  const pos = () => ({ x: Number.NaN, y: Number.NaN, rotate: Number.NaN });
  const [
    mapPos,
    stormPos,
    rimPos,
    nextPos,
    futurePos,
    haloFillPos,
    haloRimPos,
    outlinePos,
    markerPos,
  ] = Array.from({ length: 9 }, pos) as [
    ReturnType<typeof pos>,
    ReturnType<typeof pos>,
    ReturnType<typeof pos>,
    ReturnType<typeof pos>,
    ReturnType<typeof pos>,
    ReturnType<typeof pos>,
    ReturnType<typeof pos>,
    ReturnType<typeof pos>,
    ReturnType<typeof pos>,
  ];

  onCleanup(
    ui.onPlace(() => {
      const width = size();
      const u = width / span;
      const worldX = app.world.getField(player, Transform3D, "x");
      const worldZ = app.world.getField(player, Transform3D, "z");
      const cx0 = center(worldX);
      const cz0 = center(worldZ);
      const toX = (v: number) => width / 2 + (v - cx0) * u;
      const toY = (v: number) => width / 2 + (v - cz0) * u;
      placeOffset(mapImage, mapPos, Math.round(offset(worldX)), Math.round(offset(worldZ)));
      const sx = toX(match.centerX);
      const sy = toY(match.centerZ);
      placeOffset(stormFill, stormPos, sx, sy);
      placeOffset(stormRim, rimPos, sx, sy);
      const nx = toX(match.nextX);
      const ny = toY(match.nextZ);
      placeOffset(nextRing, nextPos, nx, ny);
      if (futureStormShade) placeOffset(futureStormShade, futurePos, nx, ny);
      const px = toX(worldX);
      const py = toY(worldZ);
      if (playerHaloFill) placeOffset(playerHaloFill, haloFillPos, px, py);
      if (playerHaloRim) placeOffset(playerHaloRim, haloRimPos, px, py);
      const aimAngle = detAtan2(hero.aimZ, hero.aimX);
      placeOffset(playerOutline, outlinePos, px, py, aimAngle);
      placeOffset(playerMarker, markerPos, px, py, aimAngle);
    }),
  );

  return Box(
    {
      width: size,
      height: size,
      overflow: "hidden",
      ...(!label && {
        radius: 4,
        outlineWidth: 1.5,
        outlineColor: "#08182bce",
      }),
      hit: "ignoreAll",
    },
    [
      mapImage,
      label &&
        Box({
          position: "absolute",
          inset: 0,
          background: {
            kind: "linear",
            angle: 90,
            stops: [
              { at: 0, color: "#061322" },
              { at: 0.065, color: "#06132200" },
              { at: 0.935, color: "#06132200" },
              { at: 1, color: "#061322" },
            ],
          },
        }),
      label && surveyGrid(),
      futureStormShade,
      stormFill,
      stormRim,
      nextRing,
      Drawing({
        position: "absolute",
        inset: 0,
        color: "#ffffff",
        draw(width) {
          const ctx = radarContexts.get(ui);
          if (ctx) ctx.version();
          const hasBlips = Boolean(ctx && ctx.blips.length > 0);
          const hasBearing = Boolean(label && match.nextRadius > 0);
          if (!hasBlips && !hasBearing) return undefined;
          const u = width / span;
          const worldX = pose ? pose.x : app.world.getField(player, Transform3D, "x");
          const worldZ = pose ? pose.z : app.world.getField(player, Transform3D, "z");
          const px = (v: number) => width / 2 + (v - center(worldX)) * u;
          const py = (v: number) => width / 2 + (v - center(worldZ)) * u;
          const mesh = new MeshWriter();
          let drawn = false;
          if (hasBearing) {
            const x = px(worldX),
              y = py(worldZ);
            const nx = px(match.nextX),
              ny = py(match.nextZ);
            const radius = match.nextRadius * u;
            const distance = detHypot(nx - x, ny - y);
            if (distance > radius + 22) {
              drawn = true;
              const dx = (nx - x) / distance,
                dy = (ny - y) / distance;
              const step = (t: number, side: number) =>
                mesh.vertex(x + t * dx - side * dy, y + t * dy + side * dx, 0, 0, white);
              for (let t = 18; t < distance - radius; t += 10) {
                const end = Math.min(t + 5, distance - radius);
                mesh.quad(step(t, -1), step(end, -1), step(end, 1), step(t, 1));
              }
            }
          }
          if (hasBlips && ctx) {
            const now = ui.time;
            for (const blip of ctx.blips) {
              const age = now - blip.at;
              if (age < 0 || age > blipLifetime) continue;
              const bx = px(blip.x),
                by = py(blip.z);
              if (bx < -8 || bx > width + 8 || by < -8 || by > width + 8) continue;
              drawn = true;
              const fade = 1 - age / blipLifetime;
              const core = (0xff5c3800 + Math.round(235 * fade)) >>> 0;
              const ring = (0xffa85200 + Math.round(165 * fade)) >>> 0;
              const r = (label ? 3.4 : 2.6) + age * (label ? 3.5 : 2.2);
              arc(mesh, bx, by, r, 1.3, ring, 1, 1, 12);
              arc(mesh, bx, by, 0, label ? 3.2 : 2.4, core, 1, 1, 10);
            }
          }
          return drawn ? mesh.build() : undefined;
        },
      }),
      playerHaloFill,
      playerHaloRim,
      playerOutline,
      playerMarker,
      ...(label && pose
        ? districts.map(({ x, z, en, cn }) => {
            const anchor = (value: number) => (0.5 + value / mapSize) * size();
            const width = () => Math.min(150, size() * 0.28);
            return Text(() => label(en, cn), {
              position: "absolute",
              left: () => anchor(x) - width() / 2,
              top: () => anchor(z) - 9,
              width,
              fontSize: () => Math.min(19, Math.max(14, size() / 40)),
              fontWeight: "bold",
              textAlign: "center",
              textWrap: "none",
              color: "#f0f8ff",
              textOutline: { color: "#071323e6", width: 1.65 },
              textShadow: { color: "#020c19fc", y: 2 },
              opacityMode: "cascade",
              opacity: () => {
                const dx = (Math.abs(pose.x - x) * size()) / mapSize;
                const dz = (Math.abs(pose.z - z) * size()) / mapSize;
                const clearance = Math.max(dx - width() / 2, dz - 22);
                return Math.max(0, Math.min(1, clearance / 9));
              },
            });
          })
        : []),
    ],
  );
}

function throwGuide(app: App, player: EntityId, hero: Fighter) {
  const ui = useUi();
  const physics = app.get(Physics3D);
  let path: readonly Vec3[] = [];
  let startX = 0,
    startZ = 0,
    aimX = 0,
    aimZ = 0,
    range = 0;
  return (mesh: MeshWriter, width: number, height: number, c: number, s: number) => {
    if (
      physics.stepIndex === undefined ||
      (hero.busy && hero.busy <= duration("grenade") - releaseTick)
    )
      return;
    const atX = app.world.getField(player, Transform3D, "x");
    const atY = app.world.getField(player, Transform3D, "y");
    const atZ = app.world.getField(player, Transform3D, "z");
    if (
      atX !== startX ||
      atZ !== startZ ||
      hero.aimX !== aimX ||
      hero.aimZ !== aimZ ||
      hero.throwRange !== range
    ) {
      startX = atX;
      startZ = atZ;
      aimX = hero.aimX;
      aimZ = hero.aimZ;
      range = hero.throwRange;
      path = trajectory(app, { x: atX, y: atY, z: atZ }, hero);
    }
    if (path.length === 0) return;
    const scale = height / viewHeight;
    const target = path[path.length - 1]!;
    const danger = detHypot(target.x - startX, target.z - startZ) < blastRadius;
    const tint = danger ? 0xff7549ff : 0xdcff63ff;
    const ringTint = (tint & 0xffffff00) | 0x9f;
    const lift = detCos(pitch);
    const camera = ui.services.mainView();
    const vpScale = ui.viewport.peek().scale;
    const projectPoint = (point: Vec3): { x: number; y: number } => {
      if (camera && camera.kind === "3d") {
        const projected = projectUnclipped3D(camera, point);
        if (projected.kind === "inside" || projected.kind === "outside") {
          return { x: projected.x / vpScale, y: projected.y / vpScale };
        }
      }
      const dx = point.x - startX;
      const dz = point.z - startZ;
      return {
        x: width / 2 + (c * dx + s * dz) * scale,
        y: height / 2 + ((c * dz - s * dx) * foreshortening + (1.06 - point.y) * lift) * scale,
      };
    };
    for (let i = 0; i < path.length; i++) {
      const point = path[i]!;
      const { x, y } = projectPoint(point);
      if (point === target) {
        const radius = blastRadius * scale;
        arc(mesh, x, y, radius - 2, 3, 0x05183162, 1, foreshortening, 48);
        arc(mesh, x, y, radius - 1, 1.3, ringTint, 1, foreshortening, 48);
        arc(mesh, x, y, 5, 8, dark, 1, foreshortening, 24);
        arc(mesh, x, y, 7, 4, tint, 1, foreshortening, 24);
        arc(mesh, x, y, 0, 3, tint, 1, foreshortening, 12);
      } else {
        const r = i % 3 === 0 ? 2.8 : 1.8;
        arc(mesh, x, y, r - 0.3, 1.5, dark, 1, 1, 8);
        arc(mesh, x, y, 0, r, i % 3 === 0 ? tint : white, 1, 1, 8);
      }
    }
  };
}

const reticleCache = new Map<string, string>();

// The browser moves this reticle independently of the simulation and the GPU.
function mouseReticle(gap: number, lowAmmo: boolean) {
  const key = `${gap}:${lowAmmo ? 1 : 0}`;
  const cached = reticleCache.get(key);
  if (cached) return cached;
  const fill = lowAmmo ? "#ff9871" : "#ffffff";
  const dot = lowAmmo ? "#ff7858" : "#d4fa38";
  const arms = `M${gap} 0h8.5 M-${gap} 0h-8.5 M0 ${gap}v8.5 M0 -${gap}v-8.5`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="-32 -32 64 64">
    <path d="${arms}" stroke="#041124" stroke-width="4.5" stroke-linecap="square"/>
    <path d="${arms}" stroke="${fill}" stroke-width="2.2" stroke-linecap="square"/>
    <rect x="-1.75" y="-1.75" width="3.5" height="3.5" fill="${dot}" stroke="#041124" stroke-width="1"/>
  </svg>`;
  const uri = `url("data:image/svg+xml,${encodeURIComponent(svg)}") 32 32, crosshair`;
  reticleCache.set(key, uri);
  return uri;
}

export function sights(
  app: App,
  player: EntityId,
  hero: Fighter,
  match: Match,
  { reduced, touch, pad }: Prompts,
  platform: PlatformApi,
) {
  const ui = useUi();
  const input = readInput(app, controls);
  const guide = throwGuide(app, player, hero);
  const aim = pollStore(() => {
    const { x, y, seen, canvasWidth, canvasHeight } = input.pointer;
    return {
      worldX: app.world.getField(player, Transform3D, "x"),
      worldZ: app.world.getField(player, Transform3D, "z"),
      x: canvasWidth ? x / canvasWidth : 0.5,
      y: canvasHeight ? y / canvasHeight : 0.5,
      pointer: seen,
    };
  });
  const hoveringUi = poll(() => Boolean(ui.pointer.hoveredNode));
  const gunEquipped = computed(() => isGun(hero.weapon));
  const lowAmmo = computed(
    () => isGun(hero.weapon) && hero[hero.weapon] <= weapons[hero.weapon].magazine * 0.2,
  );
  const spread = computed(() => {
    const base = hero.weapon === "scatter" ? 13 : hero.weapon === "marksman" ? 3.5 : 5.5;
    return base + hero.heat * 6.5 + (reduced() ? 0 : hero.recoil * 3.6);
  });
  // Gate `match.elapsed` outside `Drawing.draw()` so idle frames never rebuild `SmoothMesh`!
  const hitActive = computed(() => match.hit > 0 && match.elapsed - match.hit < 25);
  const native = computed(
    () =>
      platform.name === "web" &&
      gunEquipped() &&
      hero.pointerAim &&
      aim.pointer &&
      !touch() &&
      !pad() &&
      !hoveringUi(),
  );
  if (platform.name === "web") {
    const style = platform.getCanvas().style;
    const previous = style.cursor;
    const cursorStyle = computed(() => {
      if (hoveringUi()) return "pointer";
      if (native()) return mouseReticle(Math.round(spread()), lowAmmo());
      if (hero.weapon === "grenade" && hero.pointerAim && aim.pointer && !touch() && !pad()) {
        return "crosshair";
      }
      return !touch() && !pad() ? "default" : "none";
    });
    watch(() => {
      style.cursor = cursorStyle();
    });
    onCleanup(() => {
      style.cursor = previous;
    });
  }
  const reloadTrack = overlayVector(0xeb041124, {
    kind: "arc",
    cx: 0,
    cy: 0,
    inner: 23,
    outer: 27.2,
    start: -Math.PI / 2,
    sweep: () => (hero.weapon !== "grenade" && hero.busy > 0 ? full : 0),
  });
  const reloadFill = overlayVector(0xffd4fa38, {
    kind: "arc",
    cx: 0,
    cy: 0,
    inner: 24,
    outer: 26.2,
    start: -Math.PI / 2,
    sweep: () =>
      hero.weapon !== "grenade" && hero.busy > 0
        ? full * (1 - hero.busy / duration(hero.weapon))
        : 0,
  });
  const reloadPos = { x: Number.NaN, y: Number.NaN, rotate: 0 };
  const reloadFillPos = { x: Number.NaN, y: Number.NaN, rotate: 0 };
  onCleanup(
    ui.onPlace(() => {
      if (hero.weapon === "grenade" || !hero.busy) return;
      const { width, height } = ui.viewport.peek();
      const { x: ptrX, y: ptrY, seen, canvasWidth, canvasHeight } = input.pointer;
      const mouse = seen && hero.pointerAim;
      const distance = Math.min(width, height) * 0.21;
      const c = detCos(match.heading);
      const s = detSin(match.heading);
      const x = mouse
        ? (canvasWidth ? ptrX / canvasWidth : 0.5) * width
        : width / 2 + distance * (c * hero.aimX + s * hero.aimZ);
      const y = mouse
        ? (canvasHeight ? ptrY / canvasHeight : 0.5) * height
        : height / 2 + distance * (c * hero.aimZ - s * hero.aimX) * foreshortening;
      placeOffset(reloadTrack, reloadPos, x, y);
      placeOffset(reloadFill, reloadFillPos, x, y);
    }),
  );

  return Box(
    {
      position: "absolute",
      inset: 0,
      hit: "ignoreAll",
    },
    [
      Drawing({
        position: "absolute",
        inset: 0,
        hit: "ignoreAll",
        color: "#ffffff",
        draw(width, height) {
          const isGrenade = hero.weapon === "grenade";
          const showGunReticle = !isGrenade && gunEquipped() && !native();
          const showHit = !isGrenade && hitActive();
          if (!isGrenade && !showGunReticle && !showHit) return undefined;
          const mouse = aim.pointer && hero.pointerAim;
          const distance = Math.min(width, height) * 0.21;
          const c = detCos(match.heading),
            s = detSin(match.heading);
          const x = mouse ? aim.x * width : width / 2 + distance * (c * hero.aimX + s * hero.aimZ);
          const y = mouse
            ? aim.y * height
            : height / 2 + distance * (c * hero.aimZ - s * hero.aimX) * foreshortening;
          const mesh = new MeshWriter();
          if (isGrenade) {
            guide(mesh, width, height, c, s);
          } else {
            const gap = showGunReticle ? spread() : 0;
            const armTint = lowAmmo() ? 0xff9871ff : white;
            const dotTint = lowAmmo() ? 0xff7858ff : 0xd4fa38ff;
            function line(a: number, inner: number, outer: number, half: number, color: number) {
              const dx = detCos(a),
                dy = detSin(a);
              const point = (r: number, w: number) =>
                mesh.vertex(x + dx * r - dy * w, y + dy * r + dx * w, 0, 0, color);
              mesh.quad(
                point(inner, -half),
                point(outer, -half),
                point(outer, half),
                point(inner, half),
              );
            }
            let hit = false;
            let killed = false;
            let outer = 0;
            let tint = 0xe2ff42ff;
            if (showHit) {
              const age = match.elapsed - match.hit;
              killed = match.lastKill === match.hit;
              const broken = match.armorBreak === match.hit;
              hit = age < (killed ? 25 : broken ? 20 : 14);
              const impulse = reduced() ? 0 : Math.max(0, 1 - age / 6) ** 2;
              outer = (killed ? 26 : broken ? 22 : 18) + impulse * 7.5;
              tint = killed ? 0xff5634ff : broken ? 0x52edffff : 0xe2ff42ff;
            }
            if (showGunReticle || hit) {
              for (let i = 0; i < 4; i++) {
                const a = i * Math.PI * 0.5;
                if (showGunReticle) {
                  line(a, gap - 1.2, gap + 9.2, 2.2, dark);
                  line(a, gap, gap + 8, 1.15, armTint);
                }
                if (hit) {
                  const angle = a + Math.PI * 0.25;
                  line(angle, 3.5, outer + 1.8, 3.6, dark);
                  line(angle, 5, outer, 2.2, tint);
                  if (killed) {
                    line(angle, outer + 3.5, outer + 7.5, 2.5, dark);
                    line(angle, outer + 4.3, outer + 6.7, 1.3, tint);
                  }
                }
              }
            }
            if (showGunReticle) {
              line(0, -2.3, 2.3, 2.3, dark);
              line(0, -1.25, 1.25, 1.25, dotTint);
            }
          }
          return mesh.build();
        },
      }),
      reloadTrack,
      reloadFill,
    ],
  );
}
