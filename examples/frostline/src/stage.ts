import { Camera3D, CameraRig3D } from "@takten/camera";
import type { App, FrameInfo } from "@takten/core";
import { Environment3D, Light3D } from "@takten/graphics3d";
import { LiveInput } from "@takten/input";
import { affine3D, detCos, detHypot, detSin } from "@takten/math";
import { Physics3D } from "@takten/physics3d";
import type { PlatformApi } from "@takten/platform";
import { Render } from "@takten/render";
import type { SceneContext } from "@takten/scene/runtime";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { effects, flight } from "./effects";
import { cutaway } from "./cutaway";
import { soundscape } from "./royale/soundscape";
import { models } from "./models";
import { fieldMask, foregroundLayer } from "./layers";
import { hud } from "./hud";
import { operators } from "./operators";
import { outpost } from "./outpost";
import { spotted, type CanSee } from "./sight";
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
  visualPrefs,
} from "./state";
import { combatEffects } from "./royale/feedback";
import { movementEffects } from "./royale/trails";
import { Member } from "./royale/match";
import { createEffects } from "./vfx";
import { weather } from "./weather";
import { snowTracks } from "./tracks";

export function stage(app: App, context: SceneContext, platform: PlatformApi, portrait: number) {
  const { unmount, panel } = hud(app, platform, portrait);
  context.onCleanup(unmount);
  const view = models(app, context);
  const { node, world } = view;
  const render = app.get(Render);
  const player = relayEntity(app.world, "player");
  const listen = soundscape(app, context, view, player);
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
  const sunPose = {
    qx: -detSin(0.35) * detCos(1.256),
    qy: -detSin(1.256) * detCos(0.35),
    qz: -detSin(1.256) * detSin(0.35),
    qw: detCos(1.256) * detCos(0.35),
  };
  const shadowSize = 40;
  // Exact 1-texel step at 1024px (medium) and 2-texel step at 2048px (high), locking shadow edges.
  const shadowTexel = shadowSize / 1024;
  const sunBasis = affine3D.fromTRS(affine3D.identity(), {
    x: 0,
    y: 0,
    z: 0,
    ...sunPose,
    scaleX: 1,
    scaleY: 1,
    scaleZ: 1,
  });
  const sunFwdX = sunBasis.m02,
    sunFwdY = sunBasis.m12,
    sunFwdZ = sunBasis.m22;
  const rightLen = detHypot(sunFwdZ, sunFwdX) || 1;
  const sunRightX = sunFwdZ / rightLen,
    sunRightZ = -sunFwdX / rightLen;
  const sunUpX = sunFwdY * sunRightZ,
    sunUpY = sunFwdZ * sunRightX - sunFwdX * sunRightZ,
    sunUpZ = -sunFwdY * sunRightX;

  const sun = node({
    x: -16,
    y: 23,
    z: -22,
    ...sunPose,
  });
  world.add(sun, Light3D, {
    kind: "directional",
    intensity: 2.55,
    color: 0xfff0db,
    castShadow: true,
    shadowSize,
    shadowNear: 0.1,
    shadowFar: 96,
  });
  // Subtle cool back-rim light lifts operator silhouettes on the shadow side of cover.
  const rim = node({
    qx: -detSin(0.28) * detCos(-0.32),
    qy: -detSin(-0.32) * detCos(0.28),
    qz: -detSin(-0.32) * detSin(0.28),
    qw: detCos(-0.32) * detCos(0.28),
  });
  world.add(rim, Light3D, {
    kind: "directional",
    intensity: 0.42,
    color: 0x7cb8ff,
    castShadow: false,
  });
  world.add(node({}), Light3D, { kind: "ambient", color: 0x8bb6f2, intensity: 0.86 });
  const landscape = outpost(app, context, view);
  const reveal = cutaway(app, view, landscape.foreground);
  const tracks = snowTracks(app, view);
  const team = operators(app, view, portrait);
  const movement = app.components.has(Member.name)
    ? movementEffects(app, context, team, view)
    : undefined;
  const combat = movement ? combatEffects(app, context, team, movement.batches) : undefined;
  let visible: CanSee = () => false;
  const flying = flight(app, view);
  const live = app.get(LiveInput);
  const fire = effects(app, view, player, team);
  const fx = createEffects(app, context);
  const physics = app.get(Physics3D);
  const reduced = () => platform.getDisplay?.().reducedMotion ?? false;
  const shakeAllowed = () => !reduced() && visualPrefs.cameraShake;
  const sky = weather(app, context, view, camera, platform, landscape.cover);
  let trauma = 0;
  let shakeClock = 0;
  let kickX = 0;
  let kickZ = 0;
  let lastHurt = 0;
  let worldActive = true;
  function addTrauma(amount: number) {
    if (!shakeAllowed()) return;
    trauma = Math.min(1, trauma + amount);
  }
  function addKick(dx: number, dz: number) {
    if (!shakeAllowed()) return;
    kickX = Math.max(-0.45, Math.min(0.45, kickX + dx));
    kickZ = Math.max(-0.45, Math.min(0.45, kickZ + dz));
  }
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
        const dist = detHypot(x - eye.x, z - eye.z);
        const strength = Math.max(0, 1 - dist / 18);
        if (strength) {
          addTrauma(0.62 * strength);
          const norm = dist || 1;
          addKick(((eye.x - x) / norm) * 0.28 * strength, ((eye.z - z) / norm) * 0.28 * strength);
          live.rumble(0, { strong: strength, weak: strength * 0.6, duration: 0.19 });
        }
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
    app.world.read(app.world.query(Round).first(), Round, (round) =>
      app.world.read(player, Soldier, (hero) => {
        // Skip 3D scene & shadow rendering while the opaque landing splash covers the screen.
        if (round.phase === "menu") {
          if (worldActive) {
            worldActive = false;
            world.setField(camera, Camera3D, "active", false);
          }
          trauma = 0;
          kickX = 0;
          kickZ = 0;
          return;
        }
        if (!worldActive) {
          worldActive = true;
          world.setField(camera, Camera3D, "active", true);
        }
        const pose = sampleTransform3D(app.world, player, frame.alpha);
        const x = pose.m03,
          z = pose.m23;
        const height = viewHeight;
        const width = (height * render.size.width) / render.size.height;

        const dt = Math.min(frame.dt, 0.05);
        const canShake = shakeAllowed();
        if (hero.hurt && hero.hurt !== lastHurt) {
          lastHurt = hero.hurt;
          addTrauma(0.32);
          const srcLen = detHypot(hero.sourceX, hero.sourceZ) || 1;
          addKick((-hero.sourceX / srcLen) * 0.16, (-hero.sourceZ / srcLen) * 0.16);
        }
        for (const shot of shots) {
          if (shot.owner !== player) continue;
          if (shot.armorBroken) addTrauma(0.16);
          else if (shot.pellet === 0) {
            const heavy = shot.heavy || shot.precision;
            addTrauma(heavy ? 0.16 : 0.045);
            const push = heavy ? 0.14 : 0.045;
            addKick(-hero.aimX * push, -hero.aimZ * push);
          }
        }
        if (canShake && (trauma > 0 || kickX !== 0 || kickZ !== 0)) {
          shakeClock += dt;
          trauma = Math.max(0, trauma - dt * 2.6);
          const decay = Math.max(0, 1 - dt * 16);
          kickX *= decay;
          kickZ *= decay;
          if (Math.abs(kickX) < 0.001) kickX = 0;
          if (Math.abs(kickZ) < 0.001) kickZ = 0;
        } else if (!canShake) {
          trauma = 0;
          kickX = 0;
          kickZ = 0;
        }
        const c = detCos(round.heading),
          s = detSin(round.heading);
        const recoil = reduced() ? 0 : hero.recoil ** 2 * 0.048;
        const shake = canShake ? trauma * trauma * 0.34 : 0;
        const jitterR = shake * (detSin(shakeClock * 47) * 0.65 + detCos(shakeClock * 83) * 0.35);
        const jitterF = shake * (detCos(shakeClock * 53) * 0.65 + detSin(shakeClock * 97) * 0.35);
        const eyeX = x - hero.aimX * recoil + kickX + c * jitterR - s * jitterF,
          eyeZ = z - hero.aimZ * recoil + kickZ + s * jitterR + c * jitterF;
        world.set(pivot, Transform3D, {
          x: eyeX,
          y: 1.06 + shake * 0.2 * detSin(shakeClock * 61),
          z: eyeZ,
        });
        // Snap the sun position in light space to integer shadow texels to eliminate shadow crawl.
        const rawSunX = x - 16,
          rawSunY = 23,
          rawSunZ = z - 22;
        const u =
          Math.round((rawSunX * sunRightX + rawSunZ * sunRightZ) / shadowTexel) * shadowTexel;
        const v =
          Math.round((rawSunX * sunUpX + rawSunY * sunUpY + rawSunZ * sunUpZ) / shadowTexel) *
          shadowTexel;
        const w = rawSunX * sunFwdX + rawSunY * sunFwdY + rawSunZ * sunFwdZ;
        world.set(sun, Transform3D, {
          x: sunRightX * u + sunUpX * v + sunFwdX * w,
          y: sunUpY * v + sunFwdY * w,
          z: sunRightZ * u + sunUpZ * v + sunFwdZ * w,
        });
        world.setField(camera, CameraRig3D, "yaw", -round.heading);
        const { aimX, aimZ, dash } = hero;
        const facing = { aimX, aimZ, dash };
        const canSee = (tx: number, tz: number, targetHeight?: number) =>
          Math.abs(c * (tx - x) + s * (tz - z)) < width / 2 + 2 &&
          Math.abs(c * (tz - z) - s * (tx - x)) < height * 0.62 + 2 &&
          spotted(physics, x, z, facing, tx, tz, targetHeight);
        visible = canSee;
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
        combat?.(canSee);
        flying(frame.alpha, reduced(), frame.dt);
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
        sky?.(round, hero, x, z, width, height, recoil, frame.alpha);
      }),
    );
  }
  function attachments(frame: FrameInfo) {
    if (!worldActive) {
      shots.length = 0;
      return;
    }
    team.trail(frame.dt);
    movement?.draw(frame, visible, reduced());
    fire.draw(frame.dt, shots, reduced());
    shots.length = 0;
  }
  return { draw, attachments, listen };
}
