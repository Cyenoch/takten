import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { readInput } from "@takten/input";
import { detAtan2, detCos, detHypot, detSin, type Vec3 } from "@takten/math";
import { Physics3D } from "@takten/physics3d";
import type { PlatformApi } from "@takten/platform";
import { MeshWriter, projectUnclipped3D } from "@takten/render";
import { Transform3D } from "@takten/transform";
import {
  Box,
  Drawing,
  Image,
  Text,
  computed,
  on,
  onCleanup,
  poll,
  pollStore,
  signal,
  useUi,
  watch,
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

const districts = [
  [-111, -62, "Airfield", "旧机场"],
  [2, -52, "Depot", "输油站"],
  [76, -16, "Rail yard", "货运站"],
  [0, -26, "Relay", "中继站"],
  [-54, 78, "Sawmill", "锯木厂"],
  [113, 108, "Clinic", "野战医院"],
  [-34, -95, "North array", "北坡电站"],
  [113, -83, "Tank farm", "东部油库"],
  [-104, 127, "Solar field", "山麓电站"],
  [-66, 28, "Ice lake", "冰湖"],
] as const;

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

export function radar(
  app: App,
  player: EntityId,
  match: Match,
  hero: Fighter,
  size: () => number,
  label?: Prompts["label"],
) {
  const ui = useUi();
  const pose = pollStore(() => ({
    x: app.world.getField(player, Transform3D, "x"),
    z: app.world.getField(player, Transform3D, "z"),
  }));
  const span = label ? mapSize : 64;
  const limit = (mapSize - span) / 2;
  const center = (value: number) => Math.max(-limit, Math.min(limit, value));
  const chart = () => (size() * mapSize) / span;
  const offset = (value: number) => (size() - chart()) / 2 - (center(value) * size()) / span;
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
      Image({
        src: "sector.jpg",
        position: "absolute",
        width: chart,
        height: chart,
        left: 0,
        top: 0,
        x: computed(() => Math.round(offset(pose.x))),
        y: computed(() => Math.round(offset(pose.z))),
        transition: "none",
      }),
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
      Drawing({
        position: "absolute",
        inset: 0,
        color: "#ffffff",
        draw(width) {
          const mesh = new MeshWriter();
          const u = width / span;
          const px = (v: number) => width / 2 + (v - center(pose.x)) * u;
          const py = (v: number) => width / 2 + (v - center(pose.z)) * u;
          const ringSegments = label ? 96 : 48;
          // On the tactical map, subtly shade everything outside the next safe zone so
          // players immediately read safe vs future storm territory even before Ring 1 enters view.
          if (label && match.nextRadius > 0) {
            const nx = px(match.nextX),
              ny = py(match.nextZ);
            arc(
              mesh,
              nx,
              ny,
              match.nextRadius * u,
              mapSize * u * 2,
              0x1a0b3354,
              1,
              1,
              ringSegments,
            );
          }
          const cx = px(match.centerX),
            cy = py(match.centerZ);
          // The storm mesh extends past the cropped chart. Its inner rim is the
          // damaging front, while the thin white circle marks the next safe area.
          arc(mesh, cx, cy, match.radius * u, mapSize * u * 2, 0x8e32d4ac, 1, 1, ringSegments);
          arc(mesh, cx, cy, match.radius * u, 1.9, 0xebadffff, 1, 1, ringSegments);
          const x = px(pose.x),
            y = py(pose.z);
          if (match.nextRadius > 0) {
            const nx = px(match.nextX),
              ny = py(match.nextZ);
            const radius = match.nextRadius * u;
            arc(mesh, nx, ny, radius, label ? 2 : 1.3, white, 1, 1, ringSegments);
            // A straight bearing ends at the near edge of the next circle.
            const distance = detHypot(nx - x, ny - y);
            if (label && distance > radius + 22) {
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
          // Transient gunfire blips from nearby enemy volleys.
          const ctx = radarContexts.get(ui);
          if (ctx) {
            ctx.version();
            const now = ui.time;
            for (const blip of ctx.blips) {
              const age = now - blip.at;
              if (age < 0 || age > blipLifetime) continue;
              const bx = px(blip.x),
                by = py(blip.z);
              if (bx < -8 || bx > width + 8 || by < -8 || by > width + 8) continue;
              const fade = 1 - age / blipLifetime;
              const core = (0xff5c3800 + Math.round(235 * fade)) >>> 0;
              const ring = (0xffa85200 + Math.round(165 * fade)) >>> 0;
              const r = (label ? 3.4 : 2.6) + age * (label ? 3.5 : 2.2);
              arc(mesh, bx, by, r, 1.3, ring, 1, 1, 12);
              arc(mesh, bx, by, 0, label ? 3.2 : 2.4, core, 1, 1, 10);
            }
          }
          const marker = (s: number, color: number) => {
            const point = (a: number, b: number) =>
              mesh.vertex(
                x + s * (hero.aimX * a - hero.aimZ * b),
                y + s * (hero.aimZ * a + hero.aimX * b),
                0,
                0,
                color,
              );
            const tip = point(1, 0),
              base = point(-0.36, 0);
            mesh.triangle(tip, point(-0.75, 0.8), base);
            mesh.triangle(tip, base, point(-0.75, -0.8));
          };
          if (label) {
            arc(mesh, x, y, 0, 16, 0x08152792, 1, 1, 28);
            arc(mesh, x, y, 16, 1, 0xd4fa389f, 1, 1, 28);
          }
          marker(label ? 14 : 11, dark);
          marker(label ? 11 : 8, 0xe4ff2dff);
          return mesh.build();
        },
      }),
      ...(label
        ? districts.map(([x, z, en, cn]) => {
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
  return Drawing({
    position: "absolute",
    inset: 0,
    hit: "ignoreAll",
    color: "#ffffff",
    draw(width, height) {
      const mouse = aim.pointer && hero.pointerAim;
      const distance = Math.min(width, height) * 0.21;
      const c = detCos(match.heading),
        s = detSin(match.heading);
      const x = mouse ? aim.x * width : width / 2 + distance * (c * hero.aimX + s * hero.aimZ);
      const y = mouse
        ? aim.y * height
        : height / 2 + distance * (c * hero.aimZ - s * hero.aimX) * foreshortening;
      const mesh = new MeshWriter();
      if (hero.weapon === "grenade") {
        guide(mesh, width, height, c, s);
      } else {
        const showGunReticle = gunEquipped() && !native();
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
        if (hitActive()) {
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
        if (hero.busy) {
          arc(mesh, x, y, 23, 4.2, dark, 1, 1, 40);
          arc(mesh, x, y, 24, 2.2, 0xd4fa38ff, 1 - hero.busy / duration(hero.weapon), 1, 40);
        }
      }
      if (match.ring === "closing") {
        const dx = c * (match.nextX - aim.worldX) + s * (match.nextZ - aim.worldZ);
        const dz = c * (match.nextZ - aim.worldZ) - s * (match.nextX - aim.worldX);
        if (detHypot(dx, dz) > match.nextRadius + 1) {
          const dist = detHypot(dx, dz * foreshortening);
          const forward = dx / dist,
            down = (dz * foreshortening) / dist;
          const point = (s: number, t: number) =>
            mesh.vertex(
              width / 2 + forward * s - down * t,
              height / 2 + down * s + forward * t,
              0,
              0,
              0xb3fffeff,
            );
          const r = Math.min(width, height) * 0.155;
          mesh.triangle(point(r + 10, 0), point(r, 6), point(r + 3, 0));
          mesh.triangle(point(r + 10, 0), point(r + 3, 0), point(r, -6));
        }
      }
      return mesh.build();
    },
  });
}
