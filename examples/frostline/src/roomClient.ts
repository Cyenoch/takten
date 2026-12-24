import { SocketAttachment3D } from "@takten/animation";
import { AudioMixer } from "@takten/audio";
import { Camera3D, CameraRig3D } from "@takten/camera";
import { FRAME_ORDER, type App, type Plugin } from "@takten/core";
import { Read, type EntityId } from "@takten/ecs";
import { Model3D, Primitive3D } from "@takten/graphics3d";
import { LiveInput, readInput, type InputReader } from "@takten/input";
import { affine3D, detAtan2, detCos, detHypot, detSin, type Vec3 } from "@takten/math";
import {
  joinWorld,
  Networked,
  SmoothCorrection3D,
  type InputFrame,
  type WorldJoinOptions,
} from "@takten/net";
import { Physics3D, Physics3DSettings, createHitBuffer3D } from "@takten/physics3d";
import type { PlatformApi } from "@takten/platform";
import { Render, intersectPlane3D } from "@takten/render";
import { requestScene, onSceneEnter, type SceneContext } from "@takten/scene/runtime";
import { setPresentationBasis3D, Transform3D } from "@takten/transform";
import { UiApi, Text, Box, poll } from "@takten/ui";
import { along } from "./effects";
import { fly, release } from "./grenades";
import { canonicalYaw } from "./control";
import { aimPull, aimStick, controls, firePull, stopPull } from "./input";
import { mix } from "./mix";
import { models } from "./models";
import { onlineLobby } from "./royale/onlineLobby";
import { world } from "./online";
import { outpost } from "./outpost";
import { command, events, FragMotion, Pose, type Command, type Self } from "./prediction";
import { muzzleHeight } from "./sight";
import {
  entrants,
  foreshortening,
  fuseTicks,
  packs,
  pitch,
  relay,
  relayEntity,
  slots,
  viewHeight,
} from "./state";

export type RelayClient = ReturnType<typeof world.bindClient>;
type Input = Omit<InputReader<typeof controls.defs>, "buffered" | "consume" | "combo">;

function intentReader() {
  const move = { x: 0, y: 0 },
    aim = { x: 0, y: 0 };
  const ray = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: -1 }, near: 0, far: 1 };
  const plane = { x: 0, y: 0, z: 0 },
    up = { x: 0, y: 1, z: 0 };
  const intent = command.substitute();
  return (input: Input, state: Self) => {
    input.vector("move", move);
    intent.moveX = Math.round(127 * move.x);
    intent.moveZ = Math.round(127 * move.y);
    const grenade = state.weapon === 4;
    const release = grenade && input.justPressed("throw");
    input.vector("touchAim", aim);
    const touch = detHypot(aim.x, aim.y) >= aimPull;
    if (!touch) input.vector("aim", aim);
    let pull = detHypot(aim.x, aim.y);
    if (release) {
      const swipe = input.gesture("throw");
      aim.x = swipe.dx;
      aim.y = swipe.dy;
      pull =
        (detHypot(aim.x, aim.y) / aimStick.radius - aimStick.deadzone) / (1 - aimStick.deadzone);
    }
    const stick = release || pull >= aimPull;
    intent.aimYaw = state.yaw;
    intent.throwRange = state.throwRange;
    if (stick) {
      intent.aimYaw = canonicalYaw(detAtan2(-aim.x, -aim.y / foreshortening));
      if (grenade) intent.throwRange = Math.min(12, Math.max(2.5, pull * 12));
    } else if (input.pointer.ray3D(ray)) {
      plane.y = grenade ? 0 : muzzleHeight;
      const hit = intersectPlane3D(ray, plane, up);
      if (hit) {
        const dx = hit.x - state.x,
          dz = hit.z - state.z;
        const length = detHypot(dx, dz);
        if (length > 0.08) intent.aimYaw = canonicalYaw(detAtan2(-dx, -dz));
        if (grenade) intent.throwRange = Math.min(12, Math.max(2.5, length));
      }
    }
    const gun = state.weapon <= 3;
    const touchFire = touch && gun && pull >= (state.trigger === 3 ? stopPull : firePull);
    const held = input.pressed("fire") || touchFire || (!touch && stick && gun);
    intent.buttons =
      Number(held) |
      (Number(input.justPressed("fire")) << 1) |
      (Number(input.justPressed("dash")) << 2) |
      (Number(input.justPressed("reload")) << 3) |
      (Number(input.justPressed("swap")) << 4) |
      (Number(input.justPressed("use")) << 5) |
      (Number(release) << 6) |
      (Number(touchFire) << 10);
    intent.equip = 0;
    for (let i = 0; i < slots.length; i++)
      if (input.justPressed(slots[i]!)) {
        intent.equip = i + 1;
        break;
      }
    return intent;
  };
}

function coverClip(app: App) {
  const physics = app.get(Physics3D);
  const body = { shape: "sphere", radius: 0.44 } as const;
  const filter = { layers: 1 };
  const hit = createHitBuffer3D();
  const direction = { x: 0, y: 0, z: 0 };
  return (origin: Readonly<Vec3>, shown: Vec3) => {
    for (let pass = 0; pass < 2; pass++) {
      direction.x = shown.x - origin.x;
      direction.y = shown.y - origin.y;
      direction.z = shown.z - origin.z;
      const distance = detHypot(detHypot(direction.x, direction.z), direction.y);
      if (distance < 1e-6 || !physics.sweepFirst(body, origin, direction, distance, hit, filter))
        return;
      const fraction = Math.max(0, hit.distance - 0.002) / distance;
      if (pass || hit.initialOverlap) {
        shown.x = origin.x + direction.x * fraction;
        shown.y = origin.y + direction.y * fraction;
        shown.z = origin.z + direction.z * fraction;
        return;
      }
      const n = hit.normal;
      const into = (direction.x * n.x + direction.y * n.y + direction.z * n.z) * (1 - fraction);
      shown.x -= into * n.x;
      shown.y -= into * n.y;
      shown.z -= into * n.z;
    }
  };
}

export function bindRoom(app: App, options: WorldJoinOptions) {
  const session = joinWorld(app, options);
  return { session, view: world.bindClient(session) };
}

function enter(
  app: App,
  context: SceneContext,
  platform: PlatformApi,
  session: ReturnType<typeof joinWorld>,
  client: RelayClient,
) {
  session.onMessage(events[0], ({ action, result, objectId }, _, id) => {
    if (action !== 1 && action !== 2) return;
    client.resolveCue(
      id,
      action === 1 ? "fire" : "throw",
      result === 0 ? "accepted" : "rejected",
      objectId,
    );
  });
  const read = intentReader();
  const fixed = readInput(app, controls);
  const live = app.get(LiveInput);
  const visual = models(app, context);
  const { node, model, world: shown, assets } = visual;
  const root = node({});
  const body = model("ranger.voxel", { y: -0.834 }, root);
  const equipment = [
    "carbine.voxel",
    "breacher.voxel",
    "marksman.voxel",
    "frag.voxel",
    "satchel.voxel",
    "insert.voxel",
  ] as const;
  const sources = equipment.map((file) => assets.asset("model3d", file));
  const weapon = model("carbine.voxel", {});
  shown.add(weapon, SocketAttachment3D, { actor: body, socket: "grip" });
  const camera = node({});
  shown.add(camera, Camera3D, {
    projection: "orthographic",
    height: viewHeight,
    near: 0.1,
    far: 130,
    clearColor: 0x142743,
  });
  shown.add(camera, CameraRig3D, {
    subject: root,
    mode: "orbit",
    frame: "world",
    distance: 42,
    pitch,
    clock: "real",
    layers: 1,
  });
  const render = app.get(Render);
  const mixer = app.get(AudioMixer);
  const sounds = [
    assets.asset("sound", "carbine-shot-a.wav"),
    assets.asset("sound", "breacher-shot-a.wav"),
    assets.asset("sound", "marksman-shot-a.wav"),
  ];
  const pin = assets.asset("sound", "frag-pin.wav");
  const correction = new SmoothCorrection3D();
  const clip = coverClip(app);
  const basis = affine3D.identity();
  const listener = {
    x: 0,
    y: 0,
    z: 0,
    right: { x: 1, y: 0, z: 0 },
    up: { x: 0, y: 1, z: 0 },
    forward: { x: 0, y: 0, z: -1 },
    seat: 0,
  };
  const listeners = [listener];
  const landscape = outpost(app, context, visual);
  const remotes = app.world.query(Read(Networked), Read(Pose));
  const fragments = app.world.query(Read(Networked), Read(FragMotion));
  const displayedFragments: EntityId[] = [];
  let visibleFragments = 0;
  const actors = Array.from({ length: entrants - 1 }, () => {
    const id = model("warden.voxel", {});
    shown.setField(id, Model3D, "visible", false);
    return id;
  });
  const traces = Array.from({ length: 8 }, () => {
    const id = visual.decal("tracer.png", {}, 0xffffff, 1);
    shown.setField(id, Primitive3D, "visible", false);
    return { id, age: 0, x: 0, z: 0, sequence: 0 };
  });
  session.onMessage(events[2], (hit, _, id) => {
    const self = client.checkpoint();
    if (
      id.actorId !== self?.actorId ||
      id.controlGen !== self.controlGen ||
      self.tick - id.tick > 9
    )
      return;
    const trace = traces[hit.pellet];
    if (!trace || trace.sequence === id.inputSeq) return;
    trace.sequence = id.inputSeq;
    trace.age = 0.065;
    trace.x = hit.x / 100;
    trace.z = hit.z / 100;
  });
  const physics = app.get(Physics3D);
  const snow = relayEntity(app.world, "snow");
  const gravity = app.world.resource(Physics3DSettings).gravityY;
  const shells = Array.from({ length: Math.ceil(fuseTicks / packs.grenade.duration) }, () => {
    const id = model("frag.voxel", {});
    shown.setField(id, Model3D, "visible", false);
    return {
      id,
      generation: 0,
      sequence: 0,
      objectId: 0,
      age: 0,
      at: { x: 0, y: 0, z: 0 },
      velocity: { vx: 0, vy: 0, vz: 0 },
    };
  });
  let visible = 0;
  let kick = 0;
  let shot: InputFrame<Command> | undefined;
  let fired = 0;
  let pinPulled = false;
  let generation = live.cancellationGeneration(0);
  let pressed = false;
  let blocked = false;
  const cancel = () => {
    blocked = true;
    client.cancelPreview();
    live.discardPending();
  };
  context.onCleanup(
    session.onEvent((event) => {
      if (event.type === "lost" || event.type === "activated") {
        cancel();
        for (const shell of shells) shell.sequence = 0;
        shot = undefined;
        pinPulled = false;
      }
    }),
  );
  context.onCleanup(platform.lifecycle.onHide(cancel));
  context.onCleanup(
    platform.lifecycle.onShow(() => {
      cancel();
      if (client.firstTick !== undefined) client.resync(5);
    }),
  );
  client.onCorrection((before, after, reason) => {
    correction.correct(before, after, reason, before.yaw, after.yaw);
    if (reason !== "normal") {
      kick = fired = 0;
      shot = undefined;
      pinPulled = false;
      for (const trace of traces) {
        trace.sequence = trace.age = 0;
        shown.setField(trace.id, Primitive3D, "visible", false);
      }
      cancel();
    }
  });
  client.onCue((cue, frame) => {
    if (cue === "fire") {
      shot = frame;
      fired = frame.command.equip || client.state()!.weapon;
    }
    if (cue === "throw") pinPulled = true;
  });
  client.onResult((cue, status, frame, objectId, preview) => {
    if (cue === "fire" && status !== "accepted" && (preview ?? frame) === shot) kick = fired = 0;
    if (cue !== "throw") return;
    if (status !== "accepted") pinPulled = false;
    for (const shell of shells) {
      if (shell.generation !== frame.controlGen || shell.sequence !== frame.inputSeq) continue;
      if (status === "accepted") shell.objectId = objectId!;
      else if (!shell.objectId) shell.sequence = 0;
    }
  });
  function feedback(state: Self, dt: number) {
    if (fired) {
      kick = 1;
      mixer.play(sounds[fired - 1] ?? sounds[0]!, { bus: mix.weapons, volume: 0.56 });
      live.rumble(0, { strong: 0.16, weak: 0.41, duration: 0.045 });
      fired = 0;
    }
    if (pinPulled) {
      mixer.play(pin, { bus: mix.gear, volume: 0.29 });
      pinPulled = false;
    }
    for (const trace of traces) {
      if (!trace.age) continue;
      const dx = trace.x - listener.x,
        dz = trace.z - listener.z;
      shown.set(trace.id, Transform3D, {
        ...along(dx, dz),
        x: listener.x + dx / 2,
        y: muzzleHeight,
        z: listener.z + dz / 2,
        scaleX: 0.17,
        scaleY: detHypot(dx, dz),
      });
      trace.age = Math.max(0, trace.age - dt);
      shown.setField(trace.id, Primitive3D, "visible", trace.age > 0);
    }
    let count = 0;
    fragments.each((_, networked, frag) => {
      if (shells.some((shell) => shell.sequence && shell.objectId === networked.id)) return;
      const id = (displayedFragments[count] ??= model("frag.voxel", {}));
      count++;
      shown.set(id, Transform3D, { x: frag.x, y: frag.y, z: frag.z });
      shown.setField(id, Model3D, "visible", true);
    });
    while (visibleFragments > count)
      shown.setField(displayedFragments[--visibleFragments]!, Model3D, "visible", false);
    visibleFragments = count;
    const controlGen = client.checkpoint()!.controlGen;
    if (
      state.activeThrowSeq &&
      state.flags & 4 &&
      !shells.some((s) => s.generation === controlGen && s.sequence === state.activeThrowSeq)
    ) {
      const shell = shells.find((s) => !s.sequence);
      if (shell) {
        const { origin, velocity } = release(
          physics,
          state,
          { aimX: -detSin(state.yaw), aimZ: -detCos(state.yaw), throwRange: state.throwRange },
          gravity,
        );
        shell.generation = controlGen;
        shell.sequence = state.activeThrowSeq;
        shell.objectId = shell.age = 0;
        shell.at = origin;
        shell.velocity = velocity;
      }
    }
    for (const shell of shells) {
      if (shell.sequence) {
        const previous = Math.floor(shell.age);
        shell.age += dt / app.stepDt;
        if (shell.age >= fuseTicks) shell.sequence = 0;
        else
          for (let tick = previous; tick < Math.floor(shell.age); tick++)
            fly(physics, shell.at, shell.velocity, snow, gravity, app.stepDt);
        shown.set(shell.id, Transform3D, shell.at);
      }
      shown.setField(shell.id, Model3D, "visible", !!shell.sequence);
    }
  }
  const ui = app.get(UiApi);
  context.onCleanup(
    ui.mount(() => {
      const values = poll(() => {
        const state = client.state();
        return state
          ? state.health + " HP    " + state.armor + " AP    " + state.stock[state.weapon - 1]
          : "";
      });
      return Box({ position: "absolute", bottom: 20, left: 20, hit: "ignoreAll" }, [
        Text(values, { fontSize: 18, fontWeight: "bold" }),
      ]);
    }),
  );
  const sample = (input: Input, preview: boolean) => {
    const state = client.state();
    if (client.firstTick === undefined || !state || app.executionPhase !== "playing") return state;
    const current = live.cancellationGeneration(0);
    if (current !== generation) {
      generation = current;
      cancel();
    }
    if (!preview && input.justPressed("pause")) pressed = !pressed;
    const suppress =
      pressed || (preview && input.justPressed("pause")) || platform.lifecycle.hidden;
    const suppressCombat =
      suppress ||
      input.pressed("inspect") ||
      input.pressed("wheel") ||
      input.pressed("bag") ||
      input.pressed("map");
    const intent = read(input, state);
    if (suppressCombat) blocked = true;
    if (blocked) {
      if (!suppressCombat && !(intent.buttons & 3) && !intent.equip) blocked = false;
      client.cancelPreview();
      if (!preview)
        client.submit({ ...intent, buttons: 0, equip: 0, aimYaw: state.yaw }, undefined, suppress);
      return state;
    }
    if (preview) return client.preview(intent);
    client.submit(intent);
    return client.state();
  };
  const canSee = () => true;
  return {
    step: () => sample(fixed, false),
    draw(steps: number, dt: number) {
      const state = steps ? client.state() : sample(live.preview(controls, 0), true);
      if (!state) return;
      correction.sample(state, dt, listener, clip);
      const angle = state.yaw + correction.yawOffset;
      basis.m00 = basis.m22 = detCos(angle);
      basis.m02 = detSin(angle);
      basis.m20 = -basis.m02;
      basis.m03 = listener.x;
      basis.m13 = listener.y;
      basis.m23 = listener.z;
      setPresentationBasis3D(shown, root, basis, correction.snapped);
      mixer.setListenerPoses3D(listeners);
      feedback(state, dt);
      shown.setField(weapon, Model3D, "source", sources[state.weapon - 1]!);
      shown.setField(weapon, Model3D, "visible", !(state.flags & 4));
      shown.setField(body, Transform3D, "z", kick * 0.055);
      kick = Math.max(0, kick - dt * 8);
      landscape.draw(
        listener.x,
        listener.z,
        (viewHeight * render.size.width) / Math.max(1, render.size.height),
        viewHeight,
        client.displayTick / 60,
        1,
        0,
        canSee,
      );
      let count = 0;
      remotes.each((_, actor) => {
        const remote = client.sampleRemote(actor.id);
        if (!remote) return;
        const id = actors[count++]!;
        shown.set(id, Transform3D, {
          x: remote.center.x,
          y: remote.center.y - 0.834,
          z: remote.center.z,
          qy: detSin(remote.yaw / 2),
          qw: detCos(remote.yaw / 2),
        });
        shown.setField(id, Model3D, "visible", true);
      });
      while (visible > count) shown.setField(actors[--visible]!, Model3D, "visible", false);
      visible = count;
    },
    present() {
      const tick = client.displayTick;
      for (const view of render.views)
        if (view.camera === camera && view.cameraWorld === shown)
          render.onPresented(view, () => client.presented(tick));
    },
  };
}

export function roomClient(
  platform: PlatformApi,
  options: WorldJoinOptions | "online" | "paired",
  ready?: (view: RelayClient) => void,
): Plugin {
  return {
    name: "relay.client",
    build(b) {
      const active = new WeakMap<App, ReturnType<typeof enter>>();

      b.startup((app) =>
        onSceneEnter(app, ({ file, context }) => {
          if (file !== relay) return;
          const play = (session: ReturnType<typeof joinWorld>, client: RelayClient) => {
            active.set(app, enter(app, context, platform, session, client));
            ready?.(client);
          };
          if (typeof options === "string")
            onlineLobby(app, context, platform, options === "paired", world, play, () =>
              requestScene(app.world, relay),
            );
          else {
            const { session, view } = bindRoom(app, options);
            context.onCleanup(() => session.close());
            play(session, view);
          }
          context.onCleanup(() => {
            active.delete(app);
          });
        }),
      );
      b.system("input", "relay.submit", (app) => () => {
        active.get(app)?.step();
      });
      b.presentationFrame(
        "relay.prediction",
        (app) => (frame) => {
          active.get(app)?.draw(frame.steps, frame.realDt);
        },
        // After routed input.poll and before the camera reads the presentation basis.
        FRAME_ORDER.views - 1.5,
      );
      b.presentationFrame(
        "relay.displayed",
        (app) => () => active.get(app)?.present(),
        FRAME_ORDER.views + 1,
      );
    },
  };
}
