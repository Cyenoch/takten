import type { EntityId } from "@takten/ecs";
import {
  AnimationPart,
  AnimationPlayer,
  Animations,
  animationPlugin,
  IkChain2D,
  partId,
  RootMotion2D,
  rootMotionOf,
  SkinnedMesh2D,
  spawnBone,
} from "@takten/animation";
import { authoring } from "@takten/animation/authoring";
import { compileClip, compileSkin, type ClipDoc } from "@takten/animation/documents";
import { showPose } from "@takten/animation/editing";
import type { Plugin } from "@takten/core";
import { v2 } from "@takten/math";
import { particlesPlugin, type ParticleEffectDef } from "@takten/particles";
import {
  BodyType,
  box,
  CharacterController2D,
  Collider2D,
  moveAndSlide,
  physics2dPlugin,
  RigidBody2D,
  Velocity2D,
} from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
import { ComponentRegistry } from "@takten/scene";
import { Sprite } from "@takten/sprite";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { addTransform, ChildOf, Transform2D } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { Effect } from "effect";

import { pixiParticles, pixiSkinnedMeshes } from "../src/index";
import { check, close, shots } from "./report";
import { makeApp, type Scene } from "./scene";

const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLUE = [0, 0, 255];
const BLACK = [0, 0, 0];

const registry = new ComponentRegistry({
  names: { layer: ["ground", "actors", "offscreen", "ui"] },
}).use(transformAuthoring, spriteAuthoring, authoring);

const define = (s: Scene, name: string, doc: ClipDoc) =>
  s.app.get(Animations).defineClip(name, compileClip(doc, name, { registry, events: [] }));

/** A square of `size` around `x`, `y` below `parent`. */
function square(s: Scene, parent: EntityId, tint: number, x: number, y: number, size: number) {
  const e = s.sprite("white", x, y, size, size, 1, { tint });
  s.world.relate(e, ChildOf, parent);
  return e;
}

/** A lunge of 4 pixels a step towards a wall: the character is drawn up to the wall and not in it. */
async function rootMotionAtWall() {
  let hero: EntityId | undefined;
  const way = v2.vec2();
  const controller: Plugin = {
    name: "controller",
    build: (b) =>
      void b.system("update", "controller", (app) => () => {
        if (hero === undefined) return;
        rootMotionOf(app.world, hero, way);
        const velocity = { vx: way.x / app.stepDt, vy: way.y / app.stepDt };
        app.world.set(hero, CharacterController2D, velocity);
        moveAndSlide(app, hero);
      }),
  };
  const s = await makeApp(200, 100, {
    plugins: [physics2dPlugin({ backend: box2dPhysics2d() }), animationPlugin(), controller],
  });
  const { world } = s;
  const wall = world.spawn();
  addTransform(world, wall, { x: 160, y: 50 });
  world.add(wall, Collider2D, box(10, 50));
  s.sprite("white", 160, 50, 20, 100, 1, { tint: 0x0000ff });

  hero = world.spawn();
  addTransform(world, hero, { x: 30, y: 50 });
  square(s, hero, 0xff0000, 0, 0, 20);
  world.add(hero, Collider2D, box(10, 10));
  world.add(hero, RigidBody2D, { type: BodyType.Kinematic });
  world.add(hero, Velocity2D);
  world.add(hero, CharacterController2D, { upX: 0, upY: 0, skin: 0.5 });
  world.add(hero, RootMotion2D);
  const clip = define(s, "lunge", { tracks: { "Transform2D.x": { keys: { 0: 0, 1: 240 } } } });
  world.add(hero, AnimationPlayer, { clip });
  await Effect.runPromise(s.assets.whenLoaded());

  for (let i = 0; i < 11; i++) s.frame();
  const free = await s.pixels();
  shots["animation-root-motion-free"] = free.png;
  const onTheWay = [free.at(30, 50), free.at(70, 50), free.at(100, 50)];
  for (let i = 0; i < 40; i++) s.frame();
  const stopped = await s.pixels();
  shots["animation-root-motion-wall"] = stopped.png;
  const atWall = [70, 120, 137, 147, 153].map((x) => stopped.at(x, 50));
  check(
    "root motion moves the character 40 pixels in 10 steps, and a wall stops it at its face",
    close(onTheWay, [BLACK, RED, BLACK]) && close(atWall, [BLACK, BLACK, RED, RED, BLUE]),
    { onTheWay, atWall, x: world.getField(hero, Transform2D, "x") },
  );
  s.dispose();
}

const SPARK: ParticleEffectDef = {
  max: 1,
  lifetime: 1e6,
  loop: false,
  bursts: [{ at: 0, count: 1 }],
  scale: 8,
  color: [{ t: 0, color: "#00ff00" }],
};

/** The hand of a mirrored, turned character moves; the effect is where the hand is in the step of its key. */
async function effectAtPart() {
  const fetchText = () => Effect.succeed(JSON.stringify(SPARK));
  const s = await makeApp(200, 200, {
    plugins: [
      particlesPlugin({ platform: { fetchText } }),
      pixiParticles(),
      animationPlugin({ names: registry.nameLists }),
    ],
  });
  const { world } = s;
  const hero = world.spawn();
  addTransform(world, hero, { x: 100, y: 100, rotation: Math.PI / 2, scaleX: -2, scaleY: 2 });
  square(s, hero, 0x0000ff, 0, 0, 10);
  const hand = world.spawn();
  addTransform(world, hand, {});
  world.relate(hand, ChildOf, hero);
  world.add(hand, AnimationPart, { id: partId("hand") });
  square(s, hand, 0xff0000, 0, 0, 4);
  const clip = define(s, "swing", {
    tracks: { "hand:Transform2D.x": { keys: { 0: 0, 0.1: 30, 0.2: 0 } } },
    effects: {
      spark: { part: "hand", layer: "actors", zIndex: 5, keys: { 0.1: "spark.particle.json" } },
    },
  });
  world.add(hero, AnimationPlayer, { clip });
  await Effect.runPromise(s.assets.whenLoaded());
  // Turned by 90 degrees and mirrored, 30 to the right becomes 60 up.
  for (let i = 0; i < 6; i++) s.frame();
  const before = (await s.pixels()).at(100, 40);
  s.frame();
  const hit = await s.pixels();
  shots["animation-effect"] = hit.png;
  for (let i = 0; i < 12; i++) s.frame();
  const after = await s.pixels();
  shots["animation-effect-after"] = after.png;
  const seen = [before, hit.at(100, 40), hit.at(160, 100), after.at(100, 40), after.at(100, 106)];
  check(
    "an effect of a clip appears at its part in the step of its key, and stays there when the part moves on",
    !close([before], [GREEN]) && close(seen.slice(1), [GREEN, BLACK, GREEN, BLUE]),
    seen,
  );
  s.dispose();
}

/** An arm of two bones with inverse kinematics, shown at times of a clip without any step. */
async function posePreview() {
  const s = await makeApp(200, 200, { plugins: [animationPlugin()] });
  const { world } = s;
  const hero = world.spawn();
  addTransform(world, hero, { x: 40, y: 100 });
  const goal = world.spawn();
  addTransform(world, goal, { x: 100 });
  world.relate(goal, ChildOf, hero);
  world.add(goal, AnimationPart, { id: partId("goal") });
  const upper = spawnBone(world, { name: "upper", parent: hero, length: 60 });
  const lower = spawnBone(world, { name: "lower", parent: upper, x: 60, length: 60 });
  world.add(lower, IkChain2D, { target: goal });
  square(s, lower, 0xff0000, 60, 0, 20);
  const box = square(s, hero, 0x0000ff, 0, 0, 20);
  world.add(box, AnimationPart, { id: partId("box") });
  define(s, "reach", {
    tracks: {
      "goal:Transform2D.x": { keys: { 0: 100, 1: 0 } },
      "goal:Transform2D.y": { keys: { 0: 0, 1: 80 } },
      "box:Sprite.tint": { keys: { 0: "#0000ff", 1: "#00ff00" } },
    },
  });
  world.add(hero, AnimationPlayer);
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  const step = s.app.stepIndex;
  const at = async (seconds: number) => {
    showPose(s.app, hero, "reach", seconds);
    s.app.frame(0);
    const p = await s.pixels();
    shots[`animation-pose-${seconds}`] = p.png;
    // The hand at the start, the hand at the end, and the box.
    return [p.at(140, 100), p.at(40, 180), p.at(40, 100)];
  };
  const seen = [await at(0), await at(1), await at(0)];
  const start = [RED, BLACK, BLUE];
  check(
    "the pose preview shows a clip at any time, with inverse kinematics, forwards and back, without a step",
    s.app.stepIndex === step &&
      close(seen.flat(), [...start, BLACK, RED, GREEN, ...start]) &&
      world.getField(box, Sprite, "tint") === 0x0000ff,
    seen,
  );
  s.dispose();
}

/** A flag of two triangles gets a new shape with more vertices while it is drawn. */
async function replacedSkin() {
  const s = await makeApp(200, 100, { plugins: [animationPlugin(), pixiSkinnedMeshes()] });
  const { world } = s;
  const body = world.spawn();
  addTransform(world, body, { x: 20, y: 20 });
  spawnBone(world, { name: "root", parent: body });
  /** Squares of 60 next to each other. */
  const flag = (squares: number) => {
    const bones = { root: 1 };
    const vertices = Array.from({ length: (squares + 1) * 2 }, (_, i) => {
      const [column, v] = [i >> 1, i & 1];
      return [`v${i}`, { x: column * 60, y: v * 60, u: column / squares, v, bones }];
    });
    const triangles = Array.from({ length: squares * 2 }, (_, i) => [
      `t${i}`,
      `v${i} v${i + 1} v${i + 2}`,
    ]);
    const doc = {
      vertices: Object.fromEntries(vertices),
      triangles: Object.fromEntries(triangles),
    };
    return compileSkin(doc, "flag");
  };
  const animations = s.app.get(Animations);
  const skin = animations.defineSkin("flag", flag(1));
  world.add(body, SkinnedMesh2D, { skin, tint: 0xff0000, layer: 1 });
  await Effect.runPromise(s.assets.whenLoaded());
  const look = async (name: string) => {
    s.frame();
    const p = await s.pixels();
    shots[`animation-skin-${name}`] = p.png;
    return [p.at(50, 50), p.at(110, 50), p.at(170, 50)];
  };
  const before = await look("before");
  animations.replaceSkin("flag", flag(2));
  const after = await look("after");
  check(
    "a skin that is replaced while a mesh uses it is drawn in the next frame, with all of its vertices",
    close([...before, ...after], [RED, BLACK, BLACK, RED, RED, BLACK]),
    { before, after },
  );
  s.dispose();
}

export const ANIMATION_SUITES: Record<string, () => Promise<unknown>> = {
  "animation-root-motion": rootMotionAtWall,
  "animation-effect": effectAtPart,
  "animation-pose": posePreview,
  "animation-skin": replacedSkin,
};
