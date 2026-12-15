import { Read, Write, type EntityId, type World } from "@takten/ecs";
import { Assets } from "@takten/assets";
import { emitSound } from "@takten/audio";
import type { App, Plugin } from "@takten/core";
import { detAtan2 } from "@takten/math";
import { readSeats } from "@takten/net";
import { SmoothCorrection2D } from "@takten/net/smoothing";
import { emitEffect, Particles } from "@takten/particles";
import {
  addJoint,
  circle,
  Collider2D,
  ContactBegin2D,
  Joint2D,
  JointA,
  JointB,
  JointKind,
  Physics2DSettings,
  RigidBody2D,
  Velocity2D,
  type ContactEvent2D,
} from "@takten/physics2d";
import { LineCap, LineJoint, Line2D, Primitive2D, PrimitiveKind } from "@takten/shapes";
import { addTransform, ChildOf, Transform2D } from "@takten/transform";

import { readPlayers } from "./actions";
import {
  BelongsTo,
  Hit,
  LIVES,
  Match,
  Mode,
  Motion,
  NOBODY,
  Phase,
  Puck,
  Rope,
  RoundEnd,
  Weight,
} from "./components";
import { clashSparks, hitSparks, winBurst } from "./effects";
import { DIM_SEAT_COLORS, layers, SEAT_COLORS, SEATS } from "./setup";

export const WINS = 3;
/** Of one number. */
export const COUNT_STEPS = 40;
const COUNTDOWN_STEPS = 3 * COUNT_STEPS;
/** `timer` counts down from here when a round or the match is over. */
const ROUND_OVER_STEPS = 110;

const SPEED = 215;
/** Share of the difference to the wanted speed that a puck makes up per second. */
const RESPONSE = 9;
const ROPE_LONG = 96;
const ROPE_SHORT = 46;
/** A rope this much longer than it should be is held back by something, such as a post. */
const ROPE_HELD = 1;
const REEL_IN = 150;
const REEL_OUT = 320;

/** Units per second at which a weight has to arrive to hurt. */
const HURT_SPEED = 170;
const KNOCKBACK = 0.55;
const SAFE_STEPS = 75;
const ROPE_POINTS = 20;
const PUCK_RADIUS = 15;
const WEIGHT_RADIUS = 12;

const opaque = (rgb: number) => ((rgb << 8) | 0xff) >>> 0;

/** Call between steps. Online, do it before `hostGame`; clients get the host's match. */
export function enterMatch(app: App, mode: "local" | "online"): void {
  app.world.resource(Match).mode = mode === "local" ? Mode.Local : Mode.Online;
}

/** Call between steps, after closing the session. */
export function leaveMatch(app: App): void {
  app.world.resource(Match).mode = Mode.Menu;
}

function spawnPlayer(world: World, seat: number): void {
  const side = seat === 0 ? -1 : 1;
  const color = SEAT_COLORS[seat as 0 | 1];

  const puck = world.spawn();
  addTransform(world, puck, { x: side * 190, y: 0 });
  world.add(puck, Collider2D, { ...circle(PUCK_RADIUS), restitution: 0.6, friction: 0.1 });
  world.add(puck, RigidBody2D, { fixedRotation: true, canSleep: false });
  world.add(puck, Velocity2D);
  world.add(puck, Puck, { seat });
  world.add(puck, Motion);
  world.add(puck, SmoothCorrection2D);
  world.add(puck, Primitive2D, {
    kind: PrimitiveKind.Ellipse,
    width: PUCK_RADIUS * 2,
    height: PUCK_RADIUS * 2,
    fill: opaque(color),
    stroke: 0xffffffff,
    strokeWidth: 2,
    layer: layers.index("bodies"),
    zIndex: 1,
  });
  for (let i = 0; i < LIVES; i++) {
    const pip = world.spawn();
    addTransform(world, pip, { x: (i - 1) * 7, y: 0 });
    world.add(pip, Primitive2D, {
      kind: PrimitiveKind.Ellipse,
      width: 5,
      height: 5,
      fill: 0x10151fff,
      layer: layers.index("bodies"),
      zIndex: 2,
    });
    world.relate(pip, ChildOf, puck);
  }

  const weight = world.spawn();
  addTransform(world, weight, { x: side * 190, y: 60 * side });
  world.add(weight, Collider2D, {
    ...circle(WEIGHT_RADIUS),
    density: 0.9,
    restitution: 0.5,
    friction: 0.1,
  });
  world.add(weight, RigidBody2D, { linearDamping: 0.12, bullet: true, canSleep: false });
  world.add(weight, Velocity2D);
  world.add(weight, Weight, { seat });
  world.add(weight, Motion);
  world.add(weight, SmoothCorrection2D);
  world.add(weight, Primitive2D, {
    kind: PrimitiveKind.Ellipse,
    width: WEIGHT_RADIUS * 2,
    height: WEIGHT_RADIUS * 2,
    fill: 0xd7dee8ff,
    stroke: opaque(color),
    strokeWidth: 5,
    layer: layers.index("bodies"),
  });
  world.relate(weight, BelongsTo, puck);

  addJoint(world, puck, weight, {
    kind: JointKind.Distance,
    x: side * 190,
    y: 0,
    endX: side * 190,
    endY: 60 * side,
    limited: true,
    upper: ROPE_LONG,
    collide: true,
  });

  const rope = world.spawn();
  addTransform(world, rope);
  world.add(rope, Rope, { seat });
  world.add(rope, Line2D, {
    width: 4,
    tint: color,
    joint: LineJoint.Round,
    beginCap: LineCap.Round,
    endCap: LineCap.Round,
    layer: layers.index("ropes"),
  });
  world.relate(rope, BelongsTo, puck);
}

/** Who is here, and what follows from it: countdown, rounds, the end and the rematch. */
function matchSystem(app: App) {
  const { world } = app;
  const players = readPlayers(app);
  const seats = readSeats(app);
  const tick = app.get(Assets).asset("sound", "tick.wav");
  const go = app.get(Assets).asset("sound", "go.wav");
  const pucks = world.query(Read(Puck));

  const clear = () => {
    const found: EntityId[] = [];
    pucks.each((eid) => void found.push(eid));
    // Weights, ropes, pips and joints go with them.
    for (const eid of found) world.destroyImmediate(eid);
  };
  const startRound = (match: ReturnType<typeof current>) => {
    clear();
    for (let seat = 0; seat < SEATS; seat++) spawnPlayer(world, seat);
    match.round++;
    match.phase = Phase.Countdown;
    match.timer = COUNTDOWN_STEPS;
  };
  const startMatch = (match: ReturnType<typeof current>) => {
    match.round = 0;
    match.score0 = match.score1 = 0;
    match.rematch = 0;
    match.winner = NOBODY;
    startRound(match);
  };
  const current = () => world.resource(Match);

  const advance = (match: ReturnType<typeof current>) => {
    if (match.mode === Mode.Menu) {
      if (match.phase === Phase.Waiting && match.round === 0) return;
      clear();
      match.phase = match.interrupted = Phase.Waiting;
      match.round = 0;
      return;
    }

    if (match.mode === Mode.Online && !(seats.taken(0) && seats.taken(1))) {
      if (match.phase === Phase.Waiting) return;
      match.interrupted = match.phase;
      match.phase = Phase.Waiting;
      return;
    }

    switch (match.phase) {
      case Phase.Waiting:
        if (match.round === 0 || match.interrupted === Phase.MatchOver) startMatch(match);
        else if (match.interrupted === Phase.RoundOver) startRound(match);
        else {
          match.phase = Phase.Countdown;
          match.timer = COUNTDOWN_STEPS;
        }
        return;
      case Phase.Countdown:
        if (--match.timer > 0) {
          if ((match.timer + 1) % COUNT_STEPS === 0) emitSound(world, tick);
          return;
        }
        emitSound(world, go);
        match.phase = Phase.Fight;
        return;
      case Phase.RoundOver:
        if (--match.timer === 0) startRound(match);
        return;
      case Phase.MatchOver: {
        if (match.timer > 0) match.timer--;
        for (let seat = 0; seat < SEATS; seat++) {
          if (players[seat]?.justPressed("rematch")) match.rematch |= 1 << seat;
        }
        // On one device the two can talk to each other.
        const enough =
          match.mode === Mode.Local ? match.rematch !== 0 : match.rematch === (1 << SEATS) - 1;
        if (enough) startMatch(match);
      }
    }
  };
  return () => {
    const match = current();
    advance(match);
    world.resource(Physics2DSettings).paused =
      match.phase === Phase.Waiting || match.phase === Phase.Countdown;
  };
}

function steerSystem(app: App) {
  const { world } = app;
  const players = readPlayers(app);
  const pucks = world.query(Write(Puck), Write(Velocity2D));
  const ropes = world.query(Write(Joint2D));
  const bodies = world.query(Write(Motion), Read(Velocity2D));
  const move = { x: 0, y: 0 };
  return (_world: World, dt: number) => {
    const { phase } = world.resource(Match);
    if (phase !== Phase.Fight && phase !== Phase.RoundOver) return;
    const reeling = [false, false];
    pucks.each((_eid, puck, velocity) => {
      const input = players[puck.seat];
      if (!input) return;
      if (puck.safe > 0) puck.safe--;
      reeling[puck.seat] = input.pressed("reel");
      input.vector("move", move);
      const share = Math.min(1, RESPONSE * dt);
      velocity.vx += (move.x * SPEED - velocity.vx) * share;
      velocity.vy += (move.y * SPEED - velocity.vy) * share;
    });
    ropes.each((eid, joint) => {
      const puck = world.getTarget(eid, JointA);
      if (!reeling[world.getField(puck, Puck, "seat")]) {
        joint.upper = Math.min(ROPE_LONG, joint.upper + REEL_OUT * dt);
        return;
      }
      const weight = world.getTarget(eid, JointB);
      const dx = world.getField(weight, Transform2D, "x") - world.getField(puck, Transform2D, "x");
      const dy = world.getField(weight, Transform2D, "y") - world.getField(puck, Transform2D, "y");
      const length = Math.sqrt(dx * dx + dy * dy);
      // Pulling on would store up force until the weight slips off and shoots away.
      joint.upper =
        length > joint.upper + ROPE_HELD
          ? Math.min(ROPE_LONG, length)
          : Math.max(ROPE_SHORT, joint.upper - REEL_IN * dt);
    });
    bodies.each((_eid, motion, velocity) => {
      motion.vx = velocity.vx;
      motion.vy = velocity.vy;
    });
  };
}

function collisionSystem(app: App) {
  const { world } = app;
  const assets = app.get(Assets);
  const { effects } = app.get(Particles);
  const sounds = {
    hit: assets.asset("sound", "hit.wav"),
    clash: assets.asset("sound", "clash.wav"),
    bump: assets.asset("sound", "bump.wav"),
    win: assets.asset("sound", "win.wav"),
  };
  const sparks = effects.inline(hitSparks);
  const metal = effects.inline(clashSparks);
  const burst = effects.inline(winBurst);
  const pucks = world.query(Read(Puck), Read(Transform2D));

  /** How fast the two came together along the normal, before the collision changed it. */
  const impactSpeed = ({ bodyA, bodyB, nx, ny }: ContactEvent2D) => {
    const along = (body: EntityId) =>
      world.has(body, Motion)
        ? world.getField(body, Motion, "vx") * nx + world.getField(body, Motion, "vy") * ny
        : 0;
    return along(bodyA) - along(bodyB);
  };

  const strike = (weight: EntityId, puck: EntityId, ev: ContactEvent2D, speed: number) => {
    const seat = world.getField(puck, Puck, "seat");
    if (seat === world.getField(weight, Weight, "seat")) return false;
    if (speed < HURT_SPEED || world.getField(puck, Puck, "safe") > 0) return false;
    const lives = world.getField(puck, Puck, "lives") - 1;
    if (lives < 0) return false;
    world.setField(puck, Puck, "lives", lives);
    world.setField(puck, Puck, "safe", SAFE_STEPS);
    const side = ev.bodyA === weight ? 1 : -1;
    const [dx, dy] = [ev.nx * side, ev.ny * side];
    const push = speed * KNOCKBACK;
    world.setField(puck, Velocity2D, "vx", world.getField(puck, Velocity2D, "vx") + dx * push);
    world.setField(puck, Velocity2D, "vy", world.getField(puck, Velocity2D, "vy") + dy * push);

    const power = Math.min(1, speed / 500);
    world.events.emit(Hit, (hit) => {
      hit.seat = seat;
      hit.lives = lives;
      hit.dx = dx;
      hit.dy = dy;
      hit.power = power;
    });
    emitSound(world, sounds.hit, { at: ev, volume: 0.6 + power * 0.4, priority: 2 });
    emitEffect(world, sparks, {
      x: ev.x,
      y: ev.y,
      rotation: detAtan2(dy, dx),
      tint: SEAT_COLORS[seat as 0 | 1],
      layer: layers.index("effects"),
      key: puck,
    });
    return true;
  };

  const collide = (ev: ContactEvent2D) => {
    const speed = impactSpeed(ev);
    const weightA = world.has(ev.bodyA, Weight);
    const weightB = world.has(ev.bodyB, Weight);
    if (weightA && world.has(ev.bodyB, Puck) && strike(ev.bodyA, ev.bodyB, ev, speed)) return;
    if (weightB && world.has(ev.bodyA, Puck) && strike(ev.bodyB, ev.bodyA, ev, speed)) return;
    if (speed < 60) return;
    const volume = Math.min(1, speed / 400);
    if (weightA && weightB) {
      emitSound(world, sounds.clash, { at: ev, volume, priority: 1 });
      emitEffect(world, metal, {
        x: ev.x,
        y: ev.y,
        rotation: detAtan2(ev.ny, ev.nx),
        layer: layers.index("effects"),
        key: ev.bodyA,
      });
    } else {
      emitSound(world, sounds.bump, { at: ev, volume: volume * 0.6 });
    }
  };

  /** Both can lose their last life in one step. */
  const endRound = () => {
    const match = world.resource(Match);
    const lost = [false, false];
    pucks.each((_eid, puck) => {
      lost[puck.seat] = puck.lives === 0;
    });
    if (!lost[0] && !lost[1]) return;
    match.winner = lost[0] && lost[1] ? NOBODY : lost[0] ? 1 : 0;
    if (match.winner === 0) match.score0++;
    if (match.winner === 1) match.score1++;
    const over = Math.max(match.score0, match.score1) >= WINS;
    match.phase = over ? Phase.MatchOver : Phase.RoundOver;
    match.timer = ROUND_OVER_STEPS;
    if (over) match.rematch = 0;
    world.events.emit(RoundEnd, () => {});
    emitSound(world, sounds.win, { priority: 3 });
    pucks.each((eid, puck, at) => {
      if (puck.seat !== match.winner) return;
      emitEffect(world, burst, {
        x: at.x,
        y: at.y,
        tint: SEAT_COLORS[puck.seat as 0 | 1],
        layer: layers.index("effects"),
        key: eid,
      });
    });
  };

  return () => {
    if (world.resource(Match).phase !== Phase.Fight) return;
    world.events.peek(ContactBegin2D, collide);
    endRound();
  };
}

/** Part of the simulation, because only systems may write components. */
function looksSystem(app: App) {
  const { world } = app;
  const pucks = world.query(Read(Puck), Read(Transform2D), Write(Primitive2D));
  const joints = world.query(Read(Joint2D));
  const ropes = world.query(Read(Rope), Write(Line2D));
  const ends = [0, 1].map(() => ({ x0: 0, y0: 0, x1: 0, y1: 0, length: 0 }));
  return () => {
    pucks.each((eid, puck, _at, look) => {
      const dim = puck.safe > 0 && (puck.safe >> 2) % 2 === 0;
      // Not translucent: the rope ends in the middle of the puck and would show.
      look.fill = opaque((dim ? DIM_SEAT_COLORS : SEAT_COLORS)[puck.seat as 0 | 1]);
      let pip = 0;
      world.eachSource(eid, ChildOf, (child) => {
        world.setField(child, Primitive2D, "visible", pip++ < puck.lives);
      });
    });
    joints.each((eid, joint) => {
      const puck = world.getTarget(eid, JointA);
      const weight = world.getTarget(eid, JointB);
      const end = ends[world.getField(puck, Puck, "seat")];
      if (!end) return;
      end.x0 = world.getField(puck, Transform2D, "x");
      end.y0 = world.getField(puck, Transform2D, "y");
      end.x1 = world.getField(weight, Transform2D, "x");
      end.y1 = world.getField(weight, Transform2D, "y");
      end.length = joint.upper;
    });
    ropes.each((_eid, rope, line) => {
      const end = ends[rope.seat];
      if (!end) return;
      const dx = end.x1 - end.x0;
      const dy = end.y1 - end.y0;
      const distance = Math.sqrt(dx * dx + dy * dy);
      // A slack rope bends to one side.
      const slack = Math.max(0, end.length * end.length - distance * distance);
      const bend = distance > 1 ? (Math.sqrt(slack) * 0.45) / distance : 0;
      const points = line.points;
      line.pointCount = ROPE_POINTS;
      for (let i = 0; i < ROPE_POINTS; i++) {
        const t = i / (ROPE_POINTS - 1);
        const b = bend * 4 * t * (1 - t);
        points.set(i * 2, end.x0 + dx * t - dy * b);
        points.set(i * 2 + 1, end.y0 + dy * t + dx * b);
      }
    });
  };
}

/** The whole simulation. It does not know whether the other player is on this machine. */
export const matchPlugin: Plugin = {
  name: "tether.match",
  requires: ["input", "physics2d", "net", "audio", "particles", "shapes"],
  build(b) {
    b.component(Puck, Weight, Motion, Rope)
      .relation(BelongsTo)
      .resource(Match)
      .event(Hit, RoundEnd);
    b.system("preUpdate", "tether.match", matchSystem);
    b.system("update", "tether.steer", steerSystem);
    b.system("postUpdate", "tether.collisions", collisionSystem);
    b.system("last", "tether.looks", looksSystem);
  },
};
