import { expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { mat2d } from "@takten/math";
import { runTest } from "@takten/core/testing";
import { compileScene, decodeDocument, spawnScene } from "@takten/scene";
import { Sprite } from "@takten/sprite";
import { GlobalTransform2D, worldMatrixNow } from "@takten/transform";

import {
  AnimationPart,
  AnimationPlayer,
  SkinSet,
  SkinnedMesh2D,
  Skinner,
  partId,
  skinVertices,
} from "../index";
import { showPose } from "../editing";
import { registry, setup } from "../testing";
import { importDragonBones } from "./index";

/** Bones, a mesh whose vertices follow two of them, a mirrored picture and one to switch to, and a second skin. */
const ARM = {
  name: "arm",
  bone: [
    { name: "root" },
    { name: "upper", parent: "root", length: 40, transform: { x: 10, y: -5, skX: 30, skY: 30 } },
    { name: "lower", parent: "upper", length: 30, transform: { x: 40, skX: -20, skY: -20 } },
  ],
  slot: [
    { name: "sleeve", parent: "root" },
    { name: "badge", parent: "lower", color: { aM: 80 } },
  ],
  skin: [
    {
      name: "",
      slot: [
        {
          name: "sleeve",
          display: [
            {
              name: "sleeve",
              type: "mesh",
              vertices: [20, 0, 50, 5, 45, 20, 80, 25],
              uvs: [0, 0, 1, 0, 0, 1, 1, 1],
              triangles: [0, 1, 2, 1, 3, 2],
              weights: [1, 1, 1, 2, 1, 0.25, 2, 0.75, 2, 1, 0.6, 2, 0.4, 1, 2, 1],
              slotPose: [1, 0, 0, 1, 0, 0],
              bonePose: [
                1, 0.866025, 0.5, -0.5, 0.866025, 10, -5, 2, 0.984808, 0.173648, -0.173648,
                0.984808, 44.641016, 15,
              ],
            },
          ],
        },
        {
          name: "badge",
          display: [
            {
              name: "star",
              pivot: { x: 0.25, y: 1 },
              transform: { x: 12, y: 3, skX: 190, skY: 10 },
            },
            { name: "moon", path: "night/moon", transform: { x: 4 } },
          ],
        },
      ],
    },
    {
      name: "gold",
      slot: [
        {
          name: "badge",
          display: [
            {
              name: "star-gold",
              pivot: { x: 0.25, y: 1 },
              transform: { x: 12, y: 3, skX: 190, skY: 10 },
            },
          ],
        },
      ],
    },
  ],
  animation: [
    {
      name: "bend",
      duration: 20,
      playTimes: 0,
      zOrder: { frame: [{ duration: 10 }, { duration: 10, zOrder: [0, 1] }] },
      bone: [
        {
          name: "upper",
          rotateFrame: [
            { duration: 10, curve: [0.25, 0.1, 0.25, 1] },
            { duration: 10, tweenEasing: -1, rotate: 40 },
            { duration: 0 },
          ],
          scaleFrame: [
            { duration: 20, tweenEasing: 0.5 },
            { duration: 0, x: 1.5 },
          ],
        },
        {
          name: "lower",
          rotateFrame: [
            { duration: 20, tweenEasing: 0, clockwise: 1 },
            { duration: 0, rotate: -90 },
          ],
          translateFrame: [
            { duration: 10, tweenEasing: null },
            { duration: 10, tweenEasing: 2, x: 5 },
            { duration: 0, y: 8 },
          ],
        },
      ],
      slot: [
        {
          name: "badge",
          displayFrame: [{ duration: 10 }, { duration: 10, value: 1 }],
          colorFrame: [
            { duration: 20, tweenEasing: 0, value: { aM: 80 } },
            { duration: 0, value: { aM: 0 } },
          ],
        },
      ],
    },
  ],
};

/** What the official runtime (DragonBonesJS 64b6c69) shows for `ARM` at some whole frames of "bend". */
const SHOWN = [
  {
    step: 0,
    sleeve: [20, 0, 50, 5, 45, 20, 80, 25],
    badge: [0.94, 0.342, 0.342, -0.94, 55.938, 20.038],
    shown: 0,
    order: [0, 1],
    alpha: 0.8,
  },
  {
    step: 10,
    sleeve: [16.71, 6.24, 41.75, 41.39, 28.58, 38.98, 17.95, 72.96],
    badge: [-0.451, 0.951, 0.937, 0.622, 25.564, 47.618],
    shown: 0,
    order: [0, 1],
    alpha: 0.6,
  },
  {
    step: 24,
    sleeve: [16.21, 8.87, 27.78, 55.52, 29.53, 48.57, -2.2, 19.47],
    badge: [-0.967, -0.77, 0.424, -1.069, 27.712, 48.501],
    shown: 1,
    order: [1, 0],
    alpha: 0.32,
  },
  {
    step: 38,
    sleeve: [23.56, 4.59, 44.24, 28.02, 58.24, 37.36, 52.23, -3.69],
    badge: [-0.141, -1.161, 1.319, 0.319, 51.938, 32.937],
    shown: 1,
    order: [1, 0],
    alpha: 0.04,
  },
];

const importArm = (armature: object) =>
  importDragonBones({
    text: JSON.stringify({ version: "5.5", frameRate: 30, armature: [armature] }),
    folder: "arm",
  });

/**
 * A leg that reaches for the floor below a hip of changing, uneven size, a foot and a badge that keep their rotation, and
 * a mesh that was made while the leg was straight.
 */
const LEG = {
  name: "leg",
  bone: [
    { name: "root" },
    {
      name: "hip",
      parent: "root",
      transform: { x: 5, y: -60, skX: 15, skY: 15, scX: 1.2, scY: 0.9 },
    },
    {
      name: "thigh",
      parent: "hip",
      length: 30,
      transform: { skX: 80, skY: 80 },
      inheritScale: false,
    },
    { name: "calf", parent: "thigh", length: 28, transform: { x: 30, skX: 20, skY: 20 } },
    {
      name: "foot",
      parent: "calf",
      length: 12,
      transform: { x: 28, skX: 5, skY: 5 },
      inheritRotation: false,
    },
    {
      name: "badge",
      parent: "hip",
      transform: { x: 10, y: 4, skX: 30, skY: 30 },
      inheritRotation: false,
      inheritScale: false,
    },
    { name: "floor", parent: "root", transform: { x: 14, y: -8 } },
  ],
  ik: [{ name: "step", bone: "calf", target: "floor", chain: 1, bendPositive: false }],
  slot: [{ name: "skin", parent: "root" }],
  skin: [
    {
      name: "",
      slot: [
        {
          name: "skin",
          display: [
            {
              name: "skin",
              type: "mesh",
              vertices: [0, 0, 30, 5, 60, 0],
              uvs: [0, 0, 1, 0, 0, 1],
              triangles: [0, 1, 2],
              weights: [1, 2, 1, 2, 2, 0.5, 3, 0.5, 2, 3, 0.4, 4, 0.6],
              slotPose: [1, 0, 0, 1, 0, 0],
              bonePose: [2, 1, 0, 0, 1, 0, 0, 3, 1, 0, 0, 1, 30, 0, 4, 1, 0, 0, 1, 58, 0],
            },
          ],
        },
      ],
    },
  ],
  animation: [
    {
      name: "walk",
      duration: 20,
      playTimes: 0,
      bone: [
        {
          name: "hip",
          rotateFrame: [
            { duration: 20, tweenEasing: 0 },
            { duration: 0, rotate: 40 },
          ],
          scaleFrame: [
            { duration: 20, tweenEasing: 0 },
            { duration: 0, x: 1.5, y: 0.8 },
          ],
        },
        {
          name: "floor",
          translateFrame: [
            { duration: 20, tweenEasing: 0 },
            { duration: 0, x: -20, y: -10 },
          ],
        },
        {
          name: "foot",
          rotateFrame: [
            { duration: 20, tweenEasing: 0 },
            { duration: 0, rotate: -30 },
          ],
        },
      ],
    },
  ],
};

/** What the official runtime shows for `LEG` at some steps of "walk". */
const WALKED = [
  {
    step: 0,
    bones: {
      calf: [0.577, 0.817, -0.817, 0.577, -2.159, -30.867],
      foot: [0.996, 0.087, -0.087, 0.996, 14, -8],
      badge: [0.866, 0.5, -0.5, 0.866, 15.659, -53.417],
    },
    mesh: [5, -60, -6.628, -30.021, 15.657, -7.242],
  },
  {
    step: 14,
    bones: {
      calf: [0.6, 0.8, -0.8, 0.6, -9.796, -33.903],
      foot: [0.995, -0.096, 0.096, 0.995, 7, -11.5],
      badge: [0.866, 0.5, -0.5, 0.866, 15.709, -50.236],
    },
    mesh: [5, -60, -13.971, -33.636, 8.674, -10.975],
  },
  {
    step: 30,
    bones: {
      calf: [0.548, 0.836, -0.836, 0.548, -16.346, -38.92],
      foot: [0.954, -0.301, 0.301, 0.954, -1, -15.5],
      badge: [0.866, 0.5, -0.5, 0.866, 14.504, -46.169],
    },
    mesh: [5, -60, -20.194, -39.329, 0.583, -15.192],
  },
];

/** The imported prefab in a game. */
async function spawn(documents: Readonly<Record<string, string>>, file = "arm/arm.prefab") {
  const s = setup(documents);
  const { app, world, anim, assets } = s;
  const scene = decodeDocument(JSON.parse(documents[file] as string), file, registry);
  const { resolveAsset } = anim;
  const compiled = compileScene(file, {
    documents: new Map([[file, scene]]),
    registry,
    resolveAsset,
  });
  const entities = [...spawnScene(world, compiled).entities.values()];
  await runTest(assets.whenLoaded());
  const part = (name: string) =>
    entities.find(
      (e) => world.has(e, AnimationPart) && world.getField(e, AnimationPart, "id") === partId(name),
    ) as EntityId;
  const root = entities.find((e) => world.has(e, AnimationPlayer)) as EntityId;
  return { app, world, anim, assets, part, root };
}

test("DragonBones: an armature moves, bends, switches, sorts and fades as its own runtime shows it", async () => {
  const { documents, issues } = importArm(ARM);
  expect(issues).toEqual([]);
  const { app, world, part } = await spawn(documents);
  const sleeve = part("slot sleeve");
  const badges = [part("slot badge 0"), part("slot badge 1")];
  const close = (got: ArrayLike<number>, want: readonly number[], digits: number) => {
    expect(got.length).toBe(want.length);
    want.forEach((v, i) => expect(got[i]).toBeCloseTo(v, digits));
  };
  for (const { step, sleeve: vertices, badge, shown, order, alpha } of SHOWN) {
    while (app.stepIndex <= step) app.step();
    close(skinVertices(app, sleeve), vertices, 1);
    const { a, b, c, d, tx, ty } = worldMatrixNow(
      world,
      badges[shown] as EntityId,
      mat2d.identity(),
    );
    close([a, b, c, d], badge.slice(0, 4), 2);
    close([tx, ty], badge.slice(4), 1);
    expect(badges.map((e) => world.getField(e, Sprite, "visible"))).toEqual([
      shown === 0,
      shown === 1,
    ]);
    const sprite = world.get(badges[shown] as EntityId, Sprite);
    expect([world.getField(sleeve, SkinnedMesh2D, "zIndex"), sprite.zIndex]).toEqual(order);
    expect(sprite.alpha).toBeCloseTo(alpha, 2);
  }
});

test("DragonBones: bones that ignore the rotation or scale above them, inverse kinematics and meshes of another pose are as its own runtime shows them", async () => {
  const { documents, issues } = importArm(LEG);
  expect(issues).toEqual([]);
  const { app, world, part, root } = await spawn(documents, "arm/leg.prefab");
  const skin = part("slot skin");
  const check = (want: (typeof WALKED)[number]) => {
    for (const [name, matrix] of Object.entries(want.bones)) {
      const { a, b, c, d, tx, ty } = world.get(part(name), GlobalTransform2D);
      [a, b, c, d, tx, ty].forEach((v, i) => expect(v).toBeCloseTo(matrix[i] as number, 2));
    }
    const drawn = new Float32Array(want.mesh.length);
    new Skinner(app).inWorld(skin, 1, drawn);
    for (const vertices of [drawn, skinVertices(app, skin)]) {
      want.mesh.forEach((v, i) => expect(vertices[i]).toBeCloseTo(v, 2));
    }
  };
  for (const want of WALKED) {
    while (app.stepIndex <= want.step) app.step();
    check(want);
  }
  // The editor shows the same without steps.
  for (const want of WALKED) {
    showPose(app, root, "arm/leg-walk.clip.json", want.step / 60);
    check(want);
  }
});

test("DragonBones: other skins become skin sets, with one to get back to the first", async () => {
  const { app, world, anim, assets, part, root } = await spawn(importArm(ARM).documents);
  const sets = ["arm/arm-gold.skinset.json", "arm/arm-default.skinset.json"].map((f) =>
    anim.skinSet(f),
  );
  await runTest(assets.whenLoaded());
  world.add(root, SkinSet);
  const shown = sets.map((set) => {
    world.setField(root, SkinSet, "set", set);
    app.step();
    return assets.nameOf(world.getField(part("slot badge 0"), Sprite, "texture"));
  });
  expect(shown).toEqual(["arm/star-gold.png", "arm/star.png"]);
});

test("DragonBones: names never share a file, and a name from another script keeps its own", () => {
  const animation = (name: string, duration: number) => ({ name, duration });
  const arms = [
    { name: "arm", bone: [{ name: "b" }], animation: [animation("left-up", 30)] },
    {
      name: "arm-left",
      bone: [{ name: "b" }],
      animation: [animation("up", 60), animation("UP", 90)],
    },
  ];
  const files = (armature: readonly object[]) => {
    const text = JSON.stringify({ version: "5.5", frameRate: 30, armature });
    return importDragonBones({ text, folder: "x" }).documents;
  };
  const lengths = Object.entries(files(arms))
    .filter(([file]) => file.endsWith(".clip.json") && !file.includes("-rest"))
    .map(([file, text]) => [file.toLowerCase(), (JSON.parse(text) as { length: number }).length]);
  expect(new Set(lengths.map(([file]) => file)).size).toBe(3);
  expect(lengths.map(([, length]) => length)).toEqual([1, 2, 3]);

  const clips = [animation("跑", 30), animation("跳", 60)];
  const named = (list: readonly object[]) => files([{ ...arms[0], animation: list }]);
  const [once, again] = [named(clips), named(clips.toReversed())];
  for (const [file, text] of Object.entries(once)) {
    if (file.endsWith(".clip.json")) expect(again[file]).toBe(text);
  }
});

test("DragonBones: files with bones in any order, flat bones and skins of their own can be imported", async () => {
  const [root, upper, lower] = ARM.bone;
  const mesh = ARM.skin[0]?.slot[0]?.display[0];
  const thin = [1, 1, 1, 2, 1, 0.25, 2, 0.75, 2, 1, 1, 2, 0.000001, 1, 2, 1];
  const { documents, issues } = importArm({
    ...ARM,
    // The mesh names bones by their place in this list: "upper" and "lower" stay 1 and 2.
    bone: [
      { name: "tip", parent: "flat", inheritScale: false },
      upper,
      lower,
      root,
      { name: "flat", parent: "root", transform: { scX: 0, scY: 0 } },
    ],
    slot: [...ARM.slot, { name: "leaf", parent: "flat" }],
    skin: [
      {
        name: "",
        slot: [
          { name: "sleeve", display: [{ ...mesh, weights: thin }] },
          { name: "leaf", display: [{ ...mesh, name: "leaf", weights: undefined }] },
        ],
      },
      { name: "gold", slot: [{ name: "badge", display: [{ name: "star" }] }] },
    ],
    animation: [
      {
        name: "blink",
        duration: 10,
        slot: [{ name: "leaf", colorFrame: [{ duration: 10, value: { aM: 50 } }] }],
        frame: [
          { duration: 0, actions: [{ type: 10, name: "shut" }] },
          { duration: 10, actions: [{ type: 10, name: "open" }] },
        ],
      },
    ],
  });
  expect(issues.map(({ where, message }) => `${where}: ${message}`)).toEqual([
    'arm: mesh "leaf": it was left out: "flat" is scaled to nothing',
    'arm: skin "gold", slot "badge": "star" was left out: the default skin has no image in its place',
    'arm: animation "blink": the event "shut" at 0 s was left out; add it to the clip',
    'arm: animation "blink": the event "open" at 0 s was left out; add it to the clip',
  ]);
  const { app, part } = await spawn(documents);
  app.step();
  const [, , x, y] = skinVertices(app, part("slot sleeve"));
  expect([x, y].map((v) => Math.round(v as number))).toEqual([50, 5]);
});

test("DragonBones: what has no equivalent is named, and files of other versions are refused", () => {
  const { issues } = importArm({
    ...ARM,
    bone: [
      ...ARM.bone,
      { name: "foot", parent: "lower", transform: { skX: 20 } },
      { name: "wing", parent: "lower", transform: { scX: -1 } },
      { name: "claw", parent: "wing", inheritRotation: "false" },
      { name: "tip", parent: "wing", inheritScale: false, inheritReflection: false },
      { name: "hook", parent: "lower", length: 5, inheritTranslation: false },
    ],
    ik: [{ name: "grab", bone: "hook", target: "root", chain: 1 }],
    slot: [...ARM.slot, { name: "gun", parent: "lower", blendMode: "add" }],
    skin: [{ name: "", slot: [{ name: "gun", display: [{ name: "gun", type: "armature" }] }] }],
    animation: [
      {
        name: "bend",
        duration: 20,
        ffd: [{ name: "sleeve", slot: "sleeve", frame: [] }],
        ik: [{ name: "reach", frame: [] }],
        frame: [{ duration: 5 }, { duration: 15, actions: [{ type: 10, name: "hit" }] }],
      },
    ],
  });
  expect(issues.map(({ where, message }) => `${where}: ${message}`)).toEqual([
    'arm: bone "foot": a skew of 20 degrees was left out',
    'arm: bone "claw": its rotation may be another one while the bones above it are mirrored',
    'arm: bone "tip": it is mirrored with the bones above it',
    'arm: ik "grab": it was left out: "hook" does not move with the bone above it',
    'arm: slot "gun": the blend mode "add" was left out',
    'arm: slot "gun": "gun" was left out: there is no armature here',
    'arm: animation "bend", slot "sleeve": the deformation of the mesh "sleeve" was left out',
    'arm: animation "bend", ik "reach": its changes were left out',
    'arm: animation "bend": the event "hit" at 0.16667 s was left out; add it to the clip',
  ]);
  const old = JSON.stringify({ version: "4.0", armature: [] });
  expect(() => importDragonBones({ text: old, folder: "old" })).toThrow(/version "4.0"/);
  const ring = [
    { name: "a", parent: "b" },
    { name: "b", parent: "a" },
  ];
  expect(() => importArm({ name: "ring", bone: ring })).toThrow(
    "ring: bones are above each other: a < b < a",
  );
});
