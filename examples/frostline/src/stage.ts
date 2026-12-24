import { Camera3D, CameraRig3D } from "@takten/camera";
import type { App, FrameInfo } from "@takten/core";
import { Environment3D, Light3D } from "@takten/graphics3d";
import { LiveInput } from "@takten/input";
import { detCos, detHypot, detSin } from "@takten/math";
import { Physics3D } from "@takten/physics3d";
import type { PlatformApi } from "@takten/platform";
import { Render } from "@takten/render";
import type { SceneContext } from "@takten/scene/runtime";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { effects, flight } from "./effects";
import { cutaway } from "./cutaway";
import { models } from "./models";
import { fieldMask, foregroundLayer } from "./layers";
import type { Panel } from "./wheel";
import { operators } from "./operators";
import { outpost } from "./outpost";
import { spotted } from "./sight";
import {
  Collected,
  Detonated,
  Eliminated,
  pitch,
  relayEntity,
  Round,
  Soldier,
  Shot,
  viewHeight,
} from "./state";
import { createEffects } from "./vfx";
import { weather } from "./weather";
import { snowTracks } from "./tracks";

export function stage(
  app: App,
  context: SceneContext,
  platform: PlatformApi,
  panel: () => Panel["kind"],
  portrait: number,
) {
  const view = models(app, context);
  const { node, world } = view;
  const render = app.get(Render);
  const player = relayEntity(app.world, "player");
  const pivot = node({});
  const camera = node({});
  world.add(camera, Camera3D, {
    projection: "orthographic",
    layerMask: fieldMask | (1 << foregroundLayer),
    height: viewHeight,
    near: 0.1,
    far: 130,
    clearColor: 0x142743,
  });
  world.add(camera, CameraRig3D, {
    subject: pivot,
    mode: "orbit",
    frame: "world",
    distance: 42,
    pitch,
    yaw: 0,
  });
  world.add(camera, Environment3D, { toneMapping: "neutral", exposure: 1, shadows: true });
  const sun = node({
    x: -16,
    y: 23,
    z: -22,
    qx: -detSin(0.35) * detCos(1.256),
    qy: -detSin(1.256) * detCos(0.35),
    qz: -detSin(1.256) * detSin(0.35),
    qw: detCos(1.256) * detCos(0.35),
  });
  world.add(sun, Light3D, {
    kind: "directional",
    intensity: 2.18,
    color: 0xd6e6ff,
    castShadow: true,
    shadowSize: 40,
    shadowNear: 0.1,
    shadowFar: 96,
  });
  world.add(node({}), Light3D, { kind: "ambient", color: 0xd8e3ff, intensity: 1.58 });
  const landscape = outpost(app, context, view);
  const reveal = cutaway(app, view, landscape.foreground);
  const tracks = snowTracks(app, view);
  const team = operators(app, view, portrait);
  const flying = flight(app, view);
  const live = app.get(LiveInput);
  const fire = effects(app, view, player, team);
  const fx = createEffects(app, context);
  const physics = app.get(Physics3D);
  const reduced = () => platform.getDisplay?.().reducedMotion ?? false;
  const sky = weather(app, context, view, camera, platform, landscape.cover);
  context.onCleanup(
    app.onceEvent(
      Eliminated,
      (event) => event.victim,
      ({ x, z, victim }, step) => {
        if (reduced()) return;
        const eye = app.world.get(player, Transform3D);
        if (spotted(physics, eye.x, eye.z, app.world.get(player, Soldier), x, z))
          fx.eliminate({ x, y: 0, z }, (step ^ victim) >>> 0);
      },
    ),
  );
  context.onCleanup(
    app.onceEvent(
      Collected,
      (event) => event.item,
      ({ x, z, item }, step) => {
        if (!reduced()) fx.pickup({ x, y: 0, z }, (step ^ item) >>> 0);
      },
    ),
  );
  context.onCleanup(
    app.onceEvent(
      Detonated,
      (event) => event.id,
      ({ x, y, z, id }, step) => {
        const quiet = reduced();
        fire.blast(x, y, z, quiet);
        if (quiet) return;
        fx.blast({ x, y, z }, (step ^ id) >>> 0);
        const eye = app.world.get(player, Transform3D);
        const strength = Math.max(0, 1 - detHypot(x - eye.x, z - eye.z) / 16);
        if (strength) live.rumble(0, { strong: strength, weak: strength * 0.6, duration: 0.19 });
      },
    ),
  );
  const shots: ReturnType<typeof Shot.factory>[] = [];
  context.onCleanup(
    app.onceEvent(
      Shot,
      (e) => e.owner * 16 + e.pellet,
      (e) => {
        shots.push(e);
      },
    ),
  );

  function draw(frame: FrameInfo) {
    const pose = sampleTransform3D(app.world, player, frame.alpha);
    const x = pose.m03,
      z = pose.m23;
    const height = viewHeight;
    const width = (height * render.size.width) / render.size.height;
    const hero = app.world.get(player, Soldier);
    const recoil = reduced() ? 0 : hero.recoil ** 2 * 0.048;
    const eyeX = x - hero.aimX * recoil,
      eyeZ = z - hero.aimZ * recoil;
    world.set(pivot, Transform3D, { x: eyeX, y: 1.06, z: eyeZ });
    world.set(sun, Transform3D, { x: x - 16, z: z - 22 });
    const round = app.world.get(player, Round);
    world.setField(camera, CameraRig3D, "yaw", -round.heading);
    const c = detCos(round.heading),
      s = detSin(round.heading);
    const canSee = (tx: number, tz: number, targetHeight?: number) =>
      Math.abs(c * (tx - x) + s * (tz - z)) < width / 2 + 2 &&
      Math.abs(c * (tz - z) - s * (tx - x)) < height * 0.62 + 2 &&
      spotted(physics, x, z, hero, tx, tz, targetHeight);
    landscape.draw(x, z, width, height, round.elapsed / 60, c, s, canSee);
    reveal(
      eyeX,
      eyeZ,
      width,
      height,
      hero,
      round.heading,
      c,
      s,
      frame.dt,
      reduced(),
      round.phase === "active" && panel() === "play",
    );
    tracks(round.elapsed, x, z, canSee);
    team.draw(round, canSee, frame, panel() === "bag");
    flying(frame.alpha, reduced());
    for (const shot of shots) {
      if (shot.pellet === 0) team.recoil(shot.owner);
      if (shot.owner !== player || reduced()) continue;
      if (shot.armorBroken) live.rumble(0, { strong: 0.56, weak: 0.95, duration: 0.105 });
      else if (shot.pellet === 0) {
        const heavy = shot.heavy || shot.precision;
        live.rumble(0, {
          strong: heavy ? 0.48 : 0.16,
          weak: heavy ? 0.68 : 0.41,
          duration: heavy ? 0.083 : 0.045,
        });
      }
    }
    sky?.(round, hero, x, z, width, height, recoil);
  }
  function attachments(frame: FrameInfo) {
    team.trail(frame.dt);
    fire.draw(frame.dt, shots, reduced());
    shots.length = 0;
  }
  return { draw, attachments };
}
