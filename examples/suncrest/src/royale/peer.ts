import { motion } from "@project/tables";
import { createHitBuffer3D, Physics3D } from "@takten/physics3d";
import { FRAME_ORDER, type App, type FrameInfo, type Plugin } from "@takten/core";
import { NULL_ENTITY, Read, type EntityId } from "@takten/ecs";
import { detAtan2, detHypot } from "@takten/math";
import { joinWorld, Networked, type WorldClient, type WorldJoinOptions } from "@takten/net";
import type { PlatformApi } from "@takten/platform";
import { Render } from "@takten/render";
import {
  markSceneOwned,
  onSceneEnter,
  requestSceneChange,
  type SceneContext,
} from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { Transform3D, addTransform3D } from "@takten/transform";
import { selectRoute } from "./carrier";
import { along, firingHeight } from "./aim";
import { occupancy, stationCover } from "./compound";
import { Action, Aim, Intent, Motion, OperatorView, buttons } from "./control";
import { createRoyaleCameraRig } from "./cameraBlends";
import { display, valleyCamera } from "./display";
import { guardTab } from "./interface";
import { HitFeedback } from "./firefight";
import { Inventory, Pickup, Shield, Weapon } from "./items";
import { Deployment, royaleLayout } from "./layout";
import { Life, Match, Member, Ring, Squad } from "./match";
import { Footstep } from "./contact";
import { Damage, Detonation, Outcome } from "./events";
import {
  Body,
  blastCue,
  combatCue,
  hitCue,
  stepCue,
  confirmedHit,
  network,
  nearbySlots,
  panelBit,
  type ValleyClient,
  type SelfView,
} from "./network";
import { onlineLobby, regionalMatch } from "./onlineLobby";
import { orderLayout, orders } from "./orders";
import { enlist } from "./play";
import { playerInput } from "./player";
import { valleyMap, valleyScene } from "./valley";

export function peerOrders(app: App) {
  const tables = app.get(Tables),
    physics = app.get(Physics3D);
  const map = valleyMap(tables),
    cover = stationCover(app.world, map);
  const body = tables.get(motion, "operator"),
    hit = createHitBuffer3D();
  return (
    state: Pick<SelfView, "x" | "y" | "z" | "yaw" | "motion">,
    intent: ReturnType<ReturnType<typeof playerInput>>,
  ) => {
    let x = intent.dirX,
      z = intent.dirZ,
      tilt = 0;
    if (intent.aim === "ray") {
      const low =
        state.motion === "crouching" || state.motion === "sliding" || state.motion === "crawling";
      const half = low ? body.crouchedHalfHeight : body.standingHalfHeight;
      const { index, floor } = occupancy(map, {
        x: state.x,
        y: state.y - half - body.radius,
        z: state.z,
      });
      const origin = { x: intent.originX, y: intent.originY, z: intent.originZ };
      const direction = { x, y: intent.dirY, z };
      const blocked = physics.rayFirst(origin, direction, 1200, hit, {
        layers: 1,
        exclude: cover[index]?.[floor],
      });
      const target =
        blocked && !hit.initialOverlap
          ? hit.point
          : along(origin, direction, direction.y ? (state.y - origin.y) / direction.y : 0);
      x = target.x - state.x;
      z = target.z - state.z;
      const { muzzle } = firingHeight(state.y, half, body.radius);
      tilt = Math.max(
        -90,
        Math.min(90, Math.round((detAtan2(target.y - muzzle, detHypot(x, z)) * 180) / Math.PI)),
      );
    } else if (intent.aim === "direction") {
      const planar = detHypot(x, z);
      tilt =
        planar || intent.dirY
          ? Math.max(-90, Math.min(90, Math.round((detAtan2(intent.dirY, planar) * 180) / Math.PI)))
          : 0;
    }
    const yaw = x || z ? detAtan2(-x, -z) : Math.max(-Math.PI, Math.min(Math.PI, state.yaw));
    const select = intent.request === "draw" ? intent.to + 1 : intent.request === "holster" ? 3 : 0;
    return {
      moveX: Math.round((intent.moveX / 32767) * 127),
      moveZ: Math.round((intent.moveZ / 32767) * 127),
      yaw,
      tilt,
      levels:
        intent.levels |
        (intent.captured ? panelBit : 0) |
        (intent.request === "inspect" ? buttons.cancel : 0),
      lurch: Math.min(16, intent.lurch ?? 0),
      dive: intent.pitch ? 255 : 0,
      zoom: intent.zoom,
      heal: intent.request === "use" ? intent.from + 1 : 0,
      flags: select | (intent.toggle ? 4 : 0),
    };
  };
}

function project(
  app: App,
  context: SceneContext,
  match: EntityId,
  session: WorldClient,
  client: ValleyClient,
) {
  const w = app.world,
    actors = enlist(app, context, match),
    player = actors[session.player! - 1]!;
  const tables = app.get(Tables);
  const squads = actors.map((actor, index) => {
    const id = context.spawn();
    w.add(id, Squad, { match, id: index + 1 });
    w.set(actor, Member, { squad: id, controller: "retired" });
    w.setField(actor, Life, "phase", "eliminated");
    return id;
  });
  const guns = actors.map(() =>
    [0, 1].map(() => {
      const id = context.spawn();
      w.add(id, Weapon);
      return id;
    }),
  );
  const loot = Array.from({ length: nearbySlots }, () => {
    const id = context.spawn();
    addTransform3D(w, id, {});
    w.add(id, Pickup);
    return id;
  });
  const remotes = w.query(Read(Networked), Read(Body));
  context.onCleanup(
    session.onMessage(combatCue, (cue, _, identity) => {
      w.events.emit(Outcome, (e) => Object.assign(e, cue, { step: identity.tick }));
    }),
  );
  context.onCleanup(
    session.onMessage(blastCue, (cue) => {
      if (cue.item !== "none") w.events.emit(Detonation, (e) => Object.assign(e, cue));
    }),
  );
  context.onCleanup(
    session.onMessage(stepCue, (cue) => {
      const actor = actors[cue.slot]!;
      const { x, y, z } = w.get(actor, Transform3D);
      w.events.emit(Footstep, (e) =>
        Object.assign(e, {
          actor,
          x,
          y,
          z,
          weight: cue.weight,
          tag: cue.tag,
          surface: cue.surface,
        }),
      );
    }),
  );
  context.onCleanup(
    session.onMessage(hitCue, (cue, _, identity) => {
      const { head, level, ...hit } = cue;
      w.events.emit(Damage, (e) =>
        Object.assign(e, hit, {
          step: identity.tick,
          disclosed: !!hit.victim,
          zone: head ? "head" : "torso",
          levels: level === "none" ? [] : [level],
        }),
      );
    }),
  );
  context.onCleanup(
    session.onMessage(confirmedHit, ({ head, ...hit }) => {
      w.events.emit(HitFeedback, (e) =>
        Object.assign(e, hit, {
          color: head ? "gold" : "normal",
          cue: head ? "headshot" : "hit",
        }),
      );
    }),
  );
  function apply(state: SelfView) {
    const self = actors[state.slot]!,
      squad = squads[state.squad - 1]!;
    w.set(match, Match, {
      phase: state.stage,
      alive: state.alive,
      standing: state.standing,
      totalSquads: state.squads,
      seed: state.seed,
      mode: state.mode,
      id: state.match,
    });
    if (w.getField(match, Deployment, "route") === "pending") {
      const route = selectRoute(tables, state.seed, 0),
        shift = state.departure - route.departure;
      w.set(match, Deployment, {
        ...route,
        departure: state.departure,
        arrival: route.arrival + shift,
        hotZone: state.hotZone,
      });
    }
    w.set(match, Ring, {
      round: state.round,
      phase: state.ring,
      until: state.until,
      centerX: state.cx,
      centerZ: state.cz,
      radius: state.radius,
    });
    if (state.round)
      w.mutate(match, Ring, (r) => {
        r.targetX.set(state.round - 1, state.forecastX);
        r.targetZ.set(state.round - 1, state.forecastZ);
      });
    for (const [index, id] of loot.entries()) {
      w.set(id, Pickup, { item: state.loot[index]!, quantity: state.amount[index]! });
      w.set(id, Transform3D, {
        x: state.lootX[index]! / 100,
        y: state.lootY[index]! / 100,
        z: state.lootZ[index]! / 100,
      });
    }
    for (const actor of actors) {
      w.setField(actor, Life, "phase", "eliminated");
      w.setField(actor, Member, "squad", NULL_ENTITY);
    }
    remotes.each((_, net, body) => {
      const id = actors[body.slot]!;
      if (id === self) return;
      const sample = client.sampleRemote(net.id);
      const position = sample?.center ?? body;
      w.set(id, Transform3D, { x: position.x, y: position.y, z: position.z });
      w.set(id, Member, { squad: squads[body.squad - 1]!, actor: net.id });
      w.setField(id, Life, "phase", body.motion === "crawling" ? "downed" : "alive");
      w.set(id, Motion, {
        phase: body.motion,
        yaw: sample?.yaw ?? body.yaw,
        bank: body.bank,
        stride: body.stride,
        surface: body.surface,
        travelX: body.vx,
        travelZ: body.vz,
        tangentSpeed: detHypot(body.vx, body.vz),
      });
      const gun = guns[body.slot]![0]!;
      w.setField(gun, Weapon, "gun", body.gun);
      w.set(id, Inventory, {
        active: body.gun === "none" ? "holstered" : "primary",
        guns: [gun, NULL_ENTITY],
      });
    });
    w.set(squad, Squad, { status: state.status, placement: state.placement });
    w.set(player, Member, {
      squad,
      seat: session.player!,
      controller: state.status !== "competing" ? "retired" : player === self ? "human" : "observer",
    });
    w.setField(self, Member, "squad", squad);
    for (const start of [0, 7]) {
      const actor = state.stats[start]!;
      if (!actor) continue;
      const id = actors.find((id) => w.getField(id, Member, "actor") === actor);
      if (id)
        w.set(id, Member, {
          squad,
          kills: state.stats[start + 1]!,
          knocks: state.stats[start + 2]!,
          assists: state.stats[start + 3]!,
          damage: state.stats[start + 4]!,
          survivalSteps: state.stats[start + 5]!,
          revives: state.stats[start + 6]!,
        });
    }
    w.set(self, Life, {
      phase: state.phase,
      life: state.life,
      health: state.health,
      downedHealth: state.downedHealth,
      bleedOutAt: state.bleedOutAt,
    });
    w.set(self, Transform3D, { x: state.x, y: state.y, z: state.z });
    w.set(self, Motion, {
      phase: state.motion,
      since: state.since,
      bank: state.bank,
      surface: state.surface,
      stride: state.stride,
      landedAt: state.landedAt,
      yaw: state.yaw,
      travelX: state.vx,
      travelZ: state.vz,
      tangentSpeed: detHypot(state.vx, state.vz),
    });
    w.set(self, Action, { kind: state.action, start: state.start, completeAt: state.completeAt });
    w.set(self, Aim, {
      ads: state.ads,
      blend: state.blend,
      zoom: state.zoom,
      endX: state.aimX,
      endY: state.aimY,
      endZ: state.aimZ,
    });
    w.set(self, OperatorView, {
      reach: state.reach,
      cone: state.cone,
      spread: state.spread,
      sightHeight: state.height,
      recoilPitch: state.recoilPitch,
      recoilYaw: state.recoilYaw,
      ...(player !== self && { pitch: state.pitch }),
    });
    const kit = w.get(self, Inventory);
    for (const [index, shield] of [kit.evo, kit.knockdown].entries())
      w.set(shield, Shield, { item: state.shields[index]!, charge: state.charge[index]! });
    const slots = state.guns.map((gun, i) => {
      if (gun === "none") return NULL_ENTITY;
      const id = guns[state.slot]![i]!;
      w.set(id, Weapon, {
        gun,
        loaded: state.loaded[i]!,
        optic: state.optic[i]!,
        stock: state.stock[i]!,
        barrel: state.barrel[i]!,
        bolt: state.bolt[i]!,
        magazine: state.magazine[i]!,
      });
      return id;
    });
    w.set(self, Inventory, {
      guns: slots,
      revision: state.revision,
      active: state.active,
      backpack: state.backpack,
      helmet: state.helmet,
      items: state.items,
      quantities: state.quantities,
    });
  }
  return { apply, player };
}

export function valleyPeer(
  platform: PlatformApi,
  options: WorldJoinOptions | "paired" | "online",
  ready?: (view: ValleyClient) => void,
): Plugin {
  return {
    name: "valley.peer",
    build(b) {
      b.component(...royaleLayout.components).event(...royaleLayout.events, HitFeedback);
      let current: ReturnType<typeof display> | undefined,
        submit: (() => void) | undefined,
        client: ValleyClient | undefined;
      const rig = createRoyaleCameraRig();
      let waiting: ((frame: FrameInfo) => void) | undefined;
      let begin: (() => void) | undefined;
      b.startup((app) => {
        // A paired preview runs two games on one device. Use the shared low tier for both.
        if (options === "paired") app.get(Render).setQuality("low");
        onSceneEnter(app, ({ file, context, instance, world }) => {
          if (file !== valleyScene) return;
          const match = instance!.entities.get("match")!;
          world.add(match, Match, { phase: "loading" });
          world.add(match, Deployment);
          world.add(match, Ring);
          const camera = valleyCamera(app, context, rig);
          let lobbyView: "lobby" | "queue" = options === "online" ? "lobby" : "queue";
          waiting = (frame) =>
            camera.lobby(
              frame,
              rig.view === "replay" && !rig.sample.replayReady ? "replay" : lobbyView,
            );
          const guard = guardTab(platform, context);
          let connection: "waiting" | "active" | "leaving" = "waiting";
          const suspend = () => {
            if (connection !== "leaving") connection = "waiting";
            guard(false);
          };
          let back = (replay = false) => {
            connection = "leaving";
            guard(false);
            if (
              platform.name === "web" &&
              typeof location !== "undefined" &&
              options === "online" &&
              !replay
            ) {
              const url = new URL(location.href);
              url.searchParams.delete("online");
              location.assign(url.href);
              return;
            }
            requestSceneChange(world, valleyScene);
          };
          const play = (session: WorldClient, view: ValleyClient) => {
            const activate = () => {
              if (connection === "leaving") return;
              connection = "active";
              guard(view.state()?.status === "competing");
              if (!client)
                submit = () => {
                  if (connection === "active") mount(session, view);
                };
            };
            context.onCleanup(
              session.onEvent((event) => {
                if (event.type === "lost") suspend();
                if (event.type === "activated") activate();
              }),
            );
            context.onCleanup(session.onClose(suspend));
            if (session.status === "playing" && view.checkpoint()) activate();
          };
          const mount = (session: WorldClient, view: ValleyClient) => {
            client = view;
            const { apply, player } = project(app, context, match, session, view);
            const read = playerInput(app),
              encode = peerOrders(app);
            current = display(
              app,
              context,
              platform,
              match,
              player,
              camera,
              () => view.state()?.tick ?? 0,
              (replay) => back(replay),
            );
            submit = () => {
              const state = view.state();
              if (!state || connection !== "active") return;
              guard(state.status === "competing");
              if (view.firstTick !== undefined && session.status === "playing") {
                const order = orderLayout.decode(orders.bytes(world));
                if (order.kind !== "ok") throw Error("Invalid order: " + order.field);
                const intent = read(player, order.value);
                world.set(player, Intent, intent);
                world.set(player, Aim, { pointerX: intent.pointerX, pointerY: intent.pointerY });
                view.submit(encode(state, intent), undefined, platform.lifecycle.hidden);
              }
              apply(view.state() ?? state);
            };
            const initial = view.state();
            if (initial) apply(initial);
            ready?.(view);
          };
          begin = () => {
            begin = undefined;
            if (
              options === "online" &&
              platform.name !== "headless" &&
              !platform.developmentOrigin &&
              process.env.NODE_ENV !== "development"
            ) {
              lobbyView = "queue";
              regionalMatch(app, context, platform, play, () => back());
            } else if (typeof options === "string")
              back = onlineLobby(
                app,
                context,
                platform,
                options === "paired",
                network,
                play,
                back,
                (view) => {
                  lobbyView = view;
                },
              );
            else {
              const session = joinWorld(app, {
                  ...options,
                  onSpawn(id, kind) {
                    markSceneOwned(world, id);
                    options.onSpawn?.(id, kind);
                  },
                }),
                view = network.bindClient(session);
              play(session, view);
              context.onCleanup(() => session.close());
            }
          };
          context.onCleanup(() => {
            begin = undefined;
            current = undefined;
            waiting = undefined;
            client = undefined;
            submit = undefined;
          });
        });
      });
      b.beforeStep("valley.peer.orders", () => () => current?.input());
      b.system("input", "valley.peer.submit", () => () => submit?.());
      b.presentationFrame(
        "valley.peer.draw",
        () => (frame) => {
          begin?.();
          if (current) current.draw(frame);
          else waiting?.(frame);
        },
        FRAME_ORDER.poseInput,
      );
      b.presentationFrame(
        "valley.peer.sockets",
        () => (frame) => current?.attachments(frame),
        FRAME_ORDER.sockets,
      );
      b.presentationFrame(
        "valley.peer.present",
        (app) => () => {
          const render = app.get(Render),
            view = render.views.find((v) => v.kind === "3d"),
            tick = client?.displayTick;
          if (view && tick !== undefined) render.onPresented(view, () => client?.presented(tick));
        },
        FRAME_ORDER.views + 1,
      );
    },
  };
}
