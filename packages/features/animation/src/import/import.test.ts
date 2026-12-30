import { expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { mat2d } from "@takten/math";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { BlendMode, Material, registerRenderComponents } from "@takten/render";
import {
  compilePrefab,
  compileScene,
  decodeDocument,
  spawnPrefab,
  spawnScene,
  resolveDocument,
} from "@takten/scene";
import { Sprite } from "@takten/sprite";
import { GlobalTransform2D, transformPlugin, worldMatrixNow } from "@takten/transform";

import {
  AnimationPart,
  Animations,
  animationPlugin,
  presentationAnimation,
  seek,
  IkChain2D,
  AnimationPlayer,
  SkinSet,
  SkinnedMesh2D,
  Skinner,
  partId,
  skinVertices,
} from "../index";
import { showPose } from "../editing";
import { compileClip } from "../documents";
import { registry, schema, setup } from "../testing";
import { eachCue } from "../time";
import { importDragonBones, imageSequenceClip } from "./index";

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

function prefabDocuments(documents: Readonly<Record<string, string>>) {
  return new Map(
    Object.entries(documents)
      .filter(([file]) => file.endsWith(".prefab"))
      .map(([file, text]) => [file, decodeDocument(JSON.parse(text), file, registry)]),
  );
}

/** The imported prefab in a game. */
async function spawn(documents: Readonly<Record<string, string>>, file = "arm/arm.prefab") {
  const s = setup(documents);
  const { app, world, anim, assets } = s;
  const { resolveAsset } = anim;
  const compiled = compileScene(file, {
    documents: prefabDocuments(documents),
    registry,
    resolveAsset,
  });
  const byId = spawnScene(world, compiled).entities;
  const entities = [...byId.values()];
  await runTest(assets.whenLoaded());
  const part = (name: string) =>
    entities.find(
      (e) => world.has(e, AnimationPart) && world.getField(e, AnimationPart, "id") === partId(name),
    ) as EntityId;
  const root = entities.find((e) => world.has(e, AnimationPlayer)) as EntityId;
  return { app, world, anim, assets, part, root, byId };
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

test("alternate skins resolve shared mesh geometry by source skin and retain their own look", async () => {
  const mesh = {
    type: "mesh",
    name: "cloth",
    vertices: [0, 0, 10, 0, 0, 10],
    uvs: [0, 0, 1, 0, 0, 1],
    triangles: [0, 1, 2],
    transform: { x: 3 },
  };
  const skin = (name: string, display: object) => ({
    name,
    slot: [{ name: "cape", display: [display] }],
  });
  const read = (source?: string, duplicate = false) =>
    importArm({
      name: "arm",
      bone: [{ name: "root" }],
      slot: [{ name: "cape", parent: "root" }],
      skin: [
        { name: "", slot: [{ name: "cape", display: duplicate ? [mesh, mesh] : [mesh] }] },
        skin("blue", { ...mesh, vertices: [0, 0, 20, 0, 0, 20] }),
        skin("gold", {
          type: "mesh",
          name: "silk",
          share: "cloth",
          skin: source,
          transform: { x: 5 },
        }),
      ],
      animation: [{ name: "idle", duration: 30 }],
    });
  for (const source of [undefined, "blue"]) {
    const { documents, issues } = read(source);
    const { app, world, part, anim, assets, root } = await spawn(documents);
    const gold = anim.skinSet("arm/arm-gold.skinset.json");
    const original = anim.skinSet("arm/arm-default.skinset.json");
    await runTest(assets.whenLoaded());
    const cape = part("slot cape");
    world.add(root, SkinSet, { set: gold });
    app.step();
    expect(assets.nameOf(world.getField(cape, SkinnedMesh2D, "texture"))).toBe("arm/silk.png");
    expect(skinVertices(app, cape)[2]).toBe(source ? 25 : 15);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toContain(
      'shared mesh "cloth" from skin "' + (source ?? "default") + '"',
    );
    world.setField(root, SkinSet, "set", original);
    app.step();
    expect(skinVertices(app, cape)[2]).toBe(13);
  }
  expect(read("absent").issues[0]!.message).toContain('skin "absent"');
  expect(read("default", true).issues.some(({ message }) => message.includes("ambiguous"))).toBe(
    true,
  );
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
  ]);
  const { app, part } = await spawn(documents);
  app.step();
  const [, , x, y] = skinVertices(app, part("slot sleeve"));
  expect([x, y].map((v) => Math.round(v as number))).toEqual([50, 5]);
});

test("DragonBones preserves simultaneous markers, trimmed atlas regions and sampled IK weight", async () => {
  const { documents, issues } = importDragonBones({
    text: JSON.stringify({
      version: "5.5",
      frameRate: 30,
      armature: [
        {
          ...LEG,
          animation: [
            {
              name: "walk",
              playTimes: 0,
              duration: 30,
              frame: [
                {
                  actions: [
                    { type: 10, name: "contact" },
                    { type: "sound", name: "tap" },
                    { type: 10, name: "contact" },
                  ],
                },
              ],
              ik: [
                {
                  name: "step",
                  frame: [
                    { duration: 15, weight: 0, tweenEasing: 0 },
                    { duration: 15, weight: 1 },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }),
    folder: "arm",
    atlas: JSON.stringify({
      imagePath: "arm.png",
      width: 64,
      height: 64,
      SubTexture: [
        {
          name: "skin",
          x: 4,
          y: 6,
          width: 20,
          height: 16,
          frameX: -2,
          frameY: -1,
          frameWidth: 24,
          frameHeight: 20,
        },
      ],
    }),
  });
  expect(issues).toEqual([]);
  expect(documents["arm/leg.prefab"]).toContain("arm/arm.png#xywh=4,6,20,16&trim=2,1,24,20");
  const { app, world, part, root, anim } = await spawn(documents, "arm/leg.prefab");
  // The JS adapter's mesh UVs span the packed region. Takten's texture matrix
  // takes UVs relative to the original image, including the trimmed margin.
  const mesh = anim.skinOf(world.getField(part("slot skin"), SkinnedMesh2D, "skin"));
  expect(mesh.uvs[0]).toBeCloseTo(2 / 24);
  expect(mesh.uvs[1]).toBeCloseTo(1 / 20);
  expect(mesh.uvs[2]).toBeCloseTo(22 / 24);
  expect(mesh.uvs[5]).toBeCloseTo(17 / 20);
  for (const t of [0, 0.25, 0.5]) {
    showPose(app, root, "arm/leg-walk.clip.json", t);
    expect(world.getField(part("calf"), IkChain2D, "weight")).toBeCloseTo(2 * t);
  }
  const clip = anim.clipOf(world.getField(root, AnimationPlayer, "clip"));
  const heard: string[] = [];
  eachCue(clip.cues, clip.length, clip.loop, clip.length - 1, 2, 1, (cue) => {
    if (cue.kind === "marker") heard.push(cue.name);
  });
  expect(heard).toEqual(["contact", "sound:tap", "contact"]);
});

test("DragonBones atlas scale, trim, mirrored pivots and stepped combined frames survive playback", async () => {
  const arm = {
    name: "arm",
    bone: [{ name: "root" }],
    slot: [{ name: "glow", parent: "root", blendMode: "add" }],
    skin: [
      {
        name: "default",
        slot: [
          {
            name: "glow",
            display: [
              {
                name: "star",
                pivot: { x: 0.25, y: 0.5 },
                transform: { x: 20, y: 12, rotate: 90, skew: 180, scX: 2 },
              },
            ],
          },
        ],
      },
    ],
    animation: [
      {
        name: "pulse",
        duration: 15,
        scale: 2,
        playTimes: 0,
        bone: [
          {
            name: "root",
            frame: [
              { duration: 6, tweenEasing: -2, event: "stop" },
              { duration: 9, tweenEasing: 0, transform: { x: 6, scX: 2 }, sound: "turn" },
            ],
          },
        ],
      },
    ],
  };
  const atlas = {
    name: "art",
    imagePath: "glow.png",
    scale: 2,
    width: 64,
    height: 64,
    SubTexture: [
      {
        name: "star",
        x: 0,
        y: 2,
        width: 16,
        height: 12,
        frameWidth: 20,
        frameHeight: 16,
        frameX: -2,
        frameY: -1,
      },
    ],
  };
  const options = {
    text: JSON.stringify({ version: "5.5", frameRate: 30, armature: [arm] }),
    folder: "arm",
  };
  const { documents, issues } = importDragonBones({ ...options, atlas: JSON.stringify(atlas) });
  expect(issues).toEqual([]);
  const { app, world, part, anim, root, assets } = await spawn(documents);
  const star = part("slot glow");
  expect(world.getField(star, Material, "blend")).toBe(BlendMode.Add);
  expect(assets.nameOf(world.getField(star, Sprite, "texture"))).toBe(
    "arm/glow.png#xywh=0,2,16,12&trim=2,1,20,16",
  );
  const clip = anim.clipOf(world.getField(root, AnimationPlayer, "clip"));
  expect(clip.cues.map((c) => [c.time / clip.length, c.kind === "marker" && c.name])).toEqual([
    [0, "stop"],
    [0.4, "sound:turn"],
  ]);
  // Top left of the opaque region in the official Pixi 8 adapter at 0, .2, .4, .7 and 1 s.
  for (const [step, x] of [
    [0, 16.5],
    [12, 16.5],
    [24, 39],
    [42, 27.75],
    [60, 16.5],
  ] as const) {
    while (app.stepIndex <= step) app.step();
    const matrix = worldMatrixNow(world, star, mat2d.identity());
    const { anchorX, anchorY } = world.get(star, Sprite);
    const point = mat2d.transformPoint({ x: 0, y: 0 }, matrix, 2 - anchorX * 20, 1 - anchorY * 16);
    expect(point.x).toBeCloseTo(x, 2);
    expect(point.y).toBeCloseTo(9, 2);
  }
  for (const region of [{ rotated: true }, { x: 60 }, { frameX: -8 }]) {
    const source = { ...atlas, SubTexture: [{ ...atlas.SubTexture[0], ...region }] };
    expect(() => importDragonBones({ ...options, atlas: JSON.stringify(source) })).toThrow(/star/);
  }
});

test("nested displays resolve as attached prefab instances with their own player and reject cycles", () => {
  const parent = {
    name: "carrier",
    bone: [{ name: "hip" }],
    slot: [{ name: "lamp", parent: "hip" }],
    skin: [
      {
        slot: [
          {
            name: "lamp",
            display: [{ name: "arm", type: "armature", transform: { x: 15, y: -7 } }],
          },
        ],
      },
    ],
  };
  const { documents, issues } = importDragonBones({
    text: JSON.stringify({ version: "5.5", armature: [parent, ARM] }),
    folder: "arm",
  });
  expect(issues).toEqual([]);
  const docs = prefabDocuments(documents);
  const result = resolveDocument(docs, registry, "arm/carrier.prefab");
  expect(result.diagnostics).toEqual([]);
  expect(result.entities.get("slot-lamp")).toMatchObject({
    parent: "hip",
    components: { Transform2D: { x: 15, y: -7 } },
  });
  expect(result.entities.get("slot-lamp-child/arm")).toMatchObject({
    parent: "slot-lamp",
    components: { AnimationPlayer: { clip: "arm/arm-bend.clip.json" } },
  });
  expect(() => importArm({ ...parent, name: "arm" })).toThrow("nested armature cycle");
});

test("nested DragonBones actions stay in sync through a loop and silent seeks", () => {
  const lamp = {
    name: "lamp",
    bone: [{ name: "root", transform: { x: 5, y: 2 } }],
    animation: [
      { name: "idle", duration: 30, playTimes: 0, frame: [{ event: "idle" }] },
      {
        name: "swing",
        duration: 30,
        playTimes: 0,
        bone: [
          {
            name: "root",
            translateFrame: [
              { duration: 15, tweenEasing: 0 },
              { duration: 15, tweenEasing: 0, x: 10 },
            ],
          },
        ],
        frame: [
          { duration: 15, event: "flash", sound: "bell" },
          { duration: 15, event: "mid" },
        ],
      },
    ],
  };
  const carrier = {
    name: "carrier",
    bone: [{ name: "root", transform: { x: 10, y: 4, rotate: 90 } }],
    slot: [{ name: "light", parent: "root" }],
    skin: [
      {
        name: "default",
        slot: [
          {
            name: "light",
            display: [
              { name: "lamp", type: "armature", transform: { x: 15, y: -7, rotate: 90, scX: 2 } },
            ],
          },
        ],
      },
    ],
    animation: [
      {
        name: "swing",
        duration: 30,
        playTimes: 0,
        frame: [
          { duration: 15, event: "start" },
          { duration: 15, event: "turn" },
        ],
      },
    ],
  };
  const { documents, issues } = importDragonBones({
    text: JSON.stringify({ version: "5.5", frameRate: 30, armature: [carrier, lamp] }),
    folder: "arm",
  });
  expect(issues).toEqual([]);
  const heard: string[] = [];
  const app = buildTestApp(
    createApp({ presentationEntities: 16 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use({ name: "render", build: registerRenderComponents })
      .use(animationPlugin({ onPresentationMarker: ({ name }) => heard.push(name) })),
  );
  const anim = app.get(Animations);
  for (const [file, text] of Object.entries(documents)) {
    if (file.endsWith(".clip.json"))
      anim.defineClip(file, compileClip(JSON.parse(text), file, schema));
  }
  const world = app.presentation;
  const { root, entities } = spawnPrefab(
    { world },
    compilePrefab("arm/carrier.prefab", {
      documents: prefabDocuments(documents),
      registry,
      resolveAsset: anim.resolveAsset,
    }),
  );
  world.flush();
  const check = (x: number, markers: string[]) => {
    const m = worldMatrixNow(world, entities.get("slot-light-child/root")!, mat2d.identity());
    expect(m.tx).toBeCloseTo(x, 2);
    expect(m.ty).toBeCloseTo(17, 2);
    expect(heard.splice(0)).toEqual(markers);
  };
  // DragonBonesJS 64b6c69, composed slot and child matrices and frame/sound dispatch.
  app.frame(0);
  check(7, ["start", "flash", "sound:bell"]);
  app.frame(0.25);
  check(-3, []);
  app.frame(0.25);
  check(-13, ["turn", "mid"]);
  app.frame(29 / 60);
  check(6.33333, []);
  app.frame(1 / 60);
  check(7, ["start", "flash", "sound:bell"]);
  seek(presentationAnimation(app), root, 0.5, { sampleNow: true });
  check(-13, []);
  app.frame(0);
  check(-13, []);
  app.frame(1.75);
  check(-3, ["start", "flash", "sound:bell", "turn", "mid", "start", "flash", "sound:bell"]);
  seek(presentationAnimation(app), root, 0.1, { sampleNow: true });
  check(3, []);
});

test("parent and repeated child meshes bind only to bones of their own armature", async () => {
  const sockets = ["left", "right"];
  const parent = {
    ...ARM,
    slot: [...ARM.slot, ...sockets.map((name) => ({ name, parent: "root" }))],
    skin: [
      {
        name: "default",
        slot: [
          ...ARM.skin[0]!.slot,
          ...sockets.map((name) => ({
            name,
            display: [{ type: "armature", name: "child" }],
          })),
        ],
      },
    ],
  };
  const { documents } = importDragonBones({
    text: JSON.stringify({
      version: "5.5",
      frameRate: 30,
      armature: [parent, { ...ARM, name: "child" }],
    }),
    folder: "arm",
  });
  const { app, byId } = await spawn(documents);
  app.step();
  for (const prefix of ["", "slot-left-child/", "slot-right-child/"]) {
    const vertices = skinVertices(app, byId.get(prefix + "slot-sleeve")!);
    expect(Array.from(vertices)).toEqual(SHOWN[0]!.sleeve);
  }
});

test("static nested instances isolate their parts and honor attachment actions", async () => {
  const parent = {
    name: "arm",
    bone: [{ name: "root" }],
    slot: [
      { name: "first", parent: "root" },
      { name: "second", parent: "root" },
    ],
    skin: [
      {
        slot: [
          { name: "first", display: [{ name: "idle", type: "armature" }] },
          {
            name: "second",
            display: [{ name: "other", type: "armature", actions: [{ gotoAndPlay: "blink" }] }],
          },
        ],
      },
    ],
    animation: [
      { name: "walk", duration: 30, bone: [{ name: "root", translateFrame: [{ x: 2 }] }] },
    ],
  };
  const idle = { name: "idle", bone: [{ name: "root" }] };
  const other = {
    name: "other",
    bone: idle.bone,
    animation: [
      { name: "stay", duration: 30 },
      { name: "blink", duration: 30, bone: [{ name: "root", translateFrame: [{ x: 5 }] }] },
    ],
  };
  for (const animation of [parent.animation, []]) {
    const { documents, issues } = importDragonBones({
      folder: "arm",
      text: JSON.stringify({ version: "5.5", armature: [{ ...parent, animation }, idle, other] }),
    });
    expect(issues).toEqual([]);
    const { app, world, byId } = await spawn(documents);
    app.step();
    expect(worldMatrixNow(world, byId.get("slot-second-child/root")!, mat2d.identity()).tx).toBe(
      animation.length ? 7 : 5,
    );
  }
});

test("a deformation reports each unsupported easing once per mesh track", () => {
  const { issues } = importDragonBones({
    folder: "arm",
    bakeDeformationHz: 30,
    text: JSON.stringify({
      version: "5.5",
      frameRate: 30,
      armature: [
        {
          ...ARM,
          animation: ["bend", "wave"].map((name) => ({
            name,
            duration: 15,
            ffd: [
              {
                slot: "sleeve",
                name: "sleeve",
                frame: [
                  { duration: 5, tweenEasing: 1.5, vertices: [2, 3, 4, 5, 6, 7, 8, 9] },
                  { duration: 5, curve: [0, 0, 1] },
                  { duration: 5, vertices: [1, 1] },
                ],
              },
            ],
          })),
        },
      ],
    }),
  });
  for (const name of ["bend", "wave"]) {
    expect(
      issues
        .filter(({ where }) => where.includes(name) && where.includes("sleeve"))
        .map(({ message }) => message),
    ).toEqual(["an easing of 1.5 became linear", "a curve of 3 numbers became linear"]);
  }
});

test("a reviewed weighted deform is sampled at the game rate before skinning", async () => {
  const raw = {
    ...ARM,
    animation: [
      {
        name: "bend",
        duration: 30,
        playTimes: 0,
        ffd: [
          {
            slot: "sleeve",
            name: "sleeve",
            frame: [
              { duration: 15, tweenEasing: 0, offset: 2, vertices: [0, 0] },
              { duration: 15, offset: 2, vertices: [10, 4] },
            ],
          },
        ],
      },
    ],
  };
  const { documents, issues } = importDragonBones({
    text: JSON.stringify({ frameRate: 30, version: "5.5", armature: [raw] }),
    folder: "arm",
    bakeDeformationHz: 60,
  });
  expect(issues).toEqual([]);
  const { app, part, root } = await spawn(documents);
  // Weighted slot sampled with DragonBonesJS 64b6c69, including the last displayed frame.
  for (const [t, x, y] of [
    [0, 50, 5],
    [0.25, 55, 7],
    [0.5, 60, 9],
    [59 / 60, 60, 9],
  ] as const) {
    showPose(app, root, "arm/arm-bend.clip.json", t);
    const vertices = skinVertices(app, part("slot sleeve"));
    expect(vertices[2]).toBeCloseTo(x, 2);
    expect(vertices[3]).toBeCloseTo(y, 2);
  }
});

test("weighted deformation and partial IK follow the authored pose on every pass", async () => {
  const arm = {
    name: "arm",
    bone: [
      { name: "root" },
      { name: "tip", parent: "root", length: 10 },
      { name: "target", parent: "root", transform: { y: 10 } },
    ],
    ik: [{ name: "aim", bone: "tip", target: "target" }],
    slot: [{ name: "cloth", parent: "root" }],
    skin: [
      {
        name: "default",
        slot: [
          {
            name: "cloth",
            display: [
              {
                type: "mesh",
                name: "cloth",
                vertices: [0, 0, 10, 0, 0, 10],
                uvs: [0, 0, 1, 0, 0, 1],
                triangles: [0, 1, 2],
                weights: [1, 0, 1, 2, 0, 0.25, 1, 0.75, 1, 1, 1],
                slotPose: [0, 1, -1, 0, 2, 1],
                bonePose: [0, 1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0],
              },
            ],
          },
        ],
      },
    ],
    animation: [
      {
        name: "swing",
        duration: 30,
        playTimes: 0,
        ik: [
          {
            name: "aim",
            frame: [
              { duration: 15, weight: 0, tweenEasing: 0 },
              { duration: 15, weight: 1, tweenEasing: 0 },
            ],
          },
        ],
        ffd: [
          {
            slot: "cloth",
            name: "cloth",
            frame: [
              { duration: 15, tweenEasing: 0 },
              { duration: 15, offset: 2, vertices: [4, 2], tweenEasing: 0 },
            ],
          },
        ],
      },
    ],
  };
  const { documents, issues } = importDragonBones({
    text: JSON.stringify({ version: "5.5", frameRate: 30, armature: [arm] }),
    folder: "arm",
    bakeDeformationHz: 60,
  });
  expect(issues).toEqual([]);
  const { app, world, part, root } = await spawn(documents);
  // DragonBonesCPP f696143 animated IK matrices, DragonBonesJS 64b6c69 mesh with
  // the corresponding static weights (its own IK timeline reads the unblended key).
  const samples = [
    [0, 1, 0, 2, 11],
    [15, 0.707107, 0.707107, -6.113961, 10.674622],
    [30, 0, 1, -11.25, 3.75],
    [45, 0.707107, 0.707107, -6.113961, 10.674622],
    [59, 0.99863, 0.052336, 1.494341, 11.197777],
    [60, 1, 0, 2, 11],
    [75, 0.707107, 0.707107, -6.113961, 10.674622],
  ] as const;
  for (const mode of ["play", "pose"]) {
    for (const [step, a, b, x, y] of samples) {
      if (mode === "play") while (app.stepIndex <= step) app.step();
      else showPose(app, root, "arm/arm-swing.clip.json", (step % 60) / 60);
      const tip = world.get(part("tip"), GlobalTransform2D);
      expect(tip.a).toBeCloseTo(a, 4);
      expect(tip.b).toBeCloseTo(b, 4);
      const vertices = skinVertices(app, part("slot cloth"));
      expect(vertices[2]).toBeCloseTo(x, 3);
      expect(vertices[3]).toBeCloseTo(y, 3);
    }
  }
});

test("DragonBones solves the forearm from the weighted elbow and switches bend at the key", async () => {
  const arm = {
    name: "arm",
    bone: [
      { name: "root" },
      { name: "upper", parent: "root", length: 10 },
      { name: "tip", parent: "upper", length: 10, transform: { x: 10 } },
      { name: "target", parent: "root", transform: { x: 10, y: 10 } },
    ],
    ik: [{ name: "reach", bone: "tip", target: "target", chain: 1 }],
    animation: [
      {
        name: "swing",
        duration: 30,
        playTimes: 0,
        ik: [
          {
            name: "reach",
            frame: [
              { duration: 15, weight: 0, tweenEasing: 0, bendPositive: false },
              { duration: 15, weight: 1, tweenEasing: 0, bendPositive: true },
            ],
          },
        ],
      },
    ],
  };
  // DragonBonesCPP f696143, tip matrix [a, b, tx, ty] at the specified 60 Hz steps.
  const samples = [
    [0, 1, 0, 10, 0],
    [15, 0.92388, 0.382683, 7.07107, 7.07107],
    [30, 0, 1, 10, 0],
    [45, 0.707107, 0.707107, 10, 0],
    [59, 0.99863, 0.052336, 10, 0],
    [60, 1, 0, 10, 0],
    [75, 0.92388, 0.382683, 7.07107, 7.07107],
  ] as const;
  for (const sign of [1, -1]) {
    const bone = arm.bone.map((b) => (b.name === "root" ? { ...b, transform: { scX: sign } } : b));
    const { app, world, part } = await spawn(importArm({ ...arm, bone }).documents);
    for (const [step, a, b, x, y] of samples) {
      while (app.stepIndex <= step) app.step();
      const tip = world.get(part("tip"), GlobalTransform2D);
      expect(tip.a).toBeCloseTo(sign * a, 4);
      expect(tip.b).toBeCloseTo(b, 4);
      expect(tip.tx).toBeCloseTo(sign * x, 4);
      expect(tip.ty).toBeCloseTo(y, 4);
      expect(world.getField(part("tip"), IkChain2D, "flip")).toBe(step % 60 < 30);
    }
  }
  for (const [name, transform, a, b] of [
    ["target", { x: 0, y: 0 }, 0, 1],
    ["tip", { x: 0 }, 0.92388, 0.382683],
    ["target", { x: 100 }, 1, 0],
  ] as const) {
    const bone = arm.bone.map((joint) => (joint.name === name ? { ...joint, transform } : joint));
    const { app, world, part } = await spawn(importArm({ ...arm, bone }).documents);
    app.stepN(16);
    const tip = world.get(part("tip"), GlobalTransform2D);
    expect(tip.a).toBeCloseTo(a, 4);
    expect(tip.b).toBeCloseTo(b, 4);
  }
});

for (const chain of [0, 1]) {
  test(`DragonBones aims a zero-length tip on a ${chain + 1}-bone chain`, async () => {
    // DragonBonesCPP f696143 with omitted tip length, at half and full weight.
    const samples = chain
      ? ([
          [15, 0.438603, 0.898681, 9.2388, 3.82683],
          [30, 0.707107, 0.707107, 7.07107, 7.07107],
        ] as const)
      : ([
          [15, 0.707107, 0.707107, 0, 0],
          [30, 0, 1, 0, 0],
        ] as const);
    for (const sign of [1, -1]) {
      const { documents, issues } = importArm({
        name: "arm",
        bone: [
          { name: "root", transform: { scX: sign } },
          ...(chain
            ? [
                { name: "upper", parent: "root", length: 10 },
                { name: "tip", parent: "upper", transform: { x: 10, skX: 45, skY: 45 } },
              ]
            : [{ name: "tip", parent: "root" }]),
          { name: "target", parent: "root", transform: { x: chain ? 10 : 0, y: 10 } },
        ],
        ik: [{ name: "reach", bone: "tip", target: "target", chain }],
        animation: [
          {
            name: "swing",
            duration: 30,
            playTimes: 0,
            ik: [
              {
                name: "reach",
                frame: [
                  { duration: 15, weight: 0, tweenEasing: 0, bendPositive: false },
                  { duration: 15, weight: 1, tweenEasing: 0 },
                ],
              },
            ],
          },
        ],
      });
      expect(issues).toEqual([]);
      const { app, world, part } = await spawn(documents);
      for (const [step, a, b, x, y] of samples) {
        while (app.stepIndex <= step) app.step();
        const tip = world.get(part("tip"), GlobalTransform2D);
        expect(tip.a).toBeCloseTo(sign * a, 4);
        expect(tip.b).toBeCloseTo(b, 4);
        expect(tip.tx).toBeCloseTo(sign * x, 4);
        expect(tip.ty).toBeCloseTo(y, 4);
      }
    }
  });
}

test("DragonBones slot actions select the nested clip and retain cue order and multiplicity", async () => {
  const child = {
    name: "child",
    bone: [{ name: "b" }],
    animation: [
      { name: "rest", duration: 30 },
      { name: "blink", duration: 30, bone: [{ name: "b", translateFrame: [{ x: 7 }] }] },
    ],
  };
  const parent = {
    name: "arm",
    bone: [{ name: "root" }],
    slot: [{ name: "eye", parent: "root" }],
    skin: [{ slot: [{ name: "eye", display: [{ type: 1, name: "child" }] }] }],
    animation: [
      {
        name: "look",
        duration: 30,
        frame: [
          { duration: 15 },
          {
            event: "hit",
            sound: "tick",
            events: [{ name: "hit" }, { type: "sound", name: "bell" }],
          },
        ],
        slot: [
          { name: "eye", displayFrame: [{ duration: 15 }, { action: "blink", events: "hit" }] },
        ],
      },
    ],
  };
  const { documents, issues } = importDragonBones({
    folder: "arm",
    text: JSON.stringify({ version: "5.5", frameRate: 30, armature: [parent, child] }),
  });
  expect(issues).toEqual([]);
  const { app, world, root, anim, byId } = await spawn(documents);
  const clip = anim.clipOf(world.getField(root, AnimationPlayer, "clip"));
  const names: string[] = [];
  eachCue(clip.cues, clip.length, clip.loop, 0, clip.length / 2, 1, (c) => {
    if (c.kind === "marker") names.push(c.name);
  });
  expect(names).toEqual(["hit", "sound:tick", "hit", "sound:bell", "hit"]);
  for (const [time, x] of [
    [0, 0],
    [0.5, 7],
    [0.2, 0],
  ] as const) {
    showPose(app, root, "arm/arm-look.clip.json", time);
    expect(worldMatrixNow(world, byId.get("slot-eye-child/b")!, mat2d.identity()).tx).toBe(x);
  }
});

test("DragonBones merges display frame events after armature events at the same source time", () => {
  const { documents, issues } = importArm({
    ...ARM,
    animation: [
      {
        name: "bend",
        duration: 30,
        frame: [{ duration: 6 }, { duration: 24, event: "hit" }],
        slot: [
          {
            name: "badge",
            displayFrame: [
              { duration: 6, value: 0 },
              { duration: 24, value: 0, event: "hit", sound: "thud" },
            ],
          },
        ],
      },
    ],
  });
  expect(issues).toEqual([]);
  const clip = JSON.parse(documents["arm/arm-bend.clip.json"]!);
  expect(Object.values(clip.markers ?? {})).toEqual(
    ["hit", "hit", "sound:thud"].map((name) => ({ keys: { 0.2: name } })),
  );
});

test("local cues follow source names on reimport and report shortened or deleted targets", () => {
  const read = (duration: number) =>
    importDragonBones({
      folder: "arm",
      text: JSON.stringify({
        version: "5.5",
        frameRate: 30,
        armature: [
          {
            ...ARM,
            animation: duration
              ? [
                  { name: "idle", duration: 15 },
                  { name: "bend", duration, frame: [{ event: "source" }] },
                ]
              : [],
          },
        ],
      }),
      cues: [
        { armature: "arm", animation: "bend", markers: { step: { keys: { "0.25": "hit" } } } },
      ],
    });
  for (const duration of [15, 30]) {
    const clip = JSON.parse(read(duration).documents["arm/arm-bend.clip.json"]!);
    expect(clip.markers).toMatchObject({
      step: { keys: { "0.25": "hit" } },
      cue0000000000: { keys: { 0: "source" } },
    });
  }
  expect(() => read(4)).toThrow(/bend.*step.*past the end/);
  expect(() => read(0)).toThrow(/bend.*missing.*local cues/);
});

test("a Spine skeleton reports its export version and the image interchange route", () => {
  const text = JSON.stringify({ skeleton: { spine: "3.8.24" }, bones: [{ name: "root" }] });
  expect(() => importDragonBones({ text, folder: "hero" })).toThrow(
    /Spine 3\.8\.24.*PNG.*imageSequenceClip/,
  );
});

test("image sequence keeps exact frame starts and repeated marker names", () => {
  const doc = imageSequenceClip([
    { texture: "walk/0.png", milliseconds: 70 },
    { texture: "walk/1.png", milliseconds: 190, markers: ["step", "step"] },
  ]);
  const compiled = compileClip(doc, "walk.clip.json", schema);
  expect(compiled.tracks?.["Sprite.texture"]?.keys).toEqual({
    0: "walk/0.png",
    0.07: "walk/1.png",
  });
  expect(doc.length).toBe(0.26);
  expect(doc.tracks?.["Sprite.texture"]?.keys).toEqual({ 0: "walk/0.png", 0.07: "walk/1.png" });
  expect(Object.values(doc.markers ?? {}).map((m) => m.keys[0.07])).toEqual(["step", "step"]);
});

test("DragonBones wraps a spinning bone along the short arc after its authored turn", async () => {
  const { documents } = importArm({
    name: "arm",
    bone: [{ name: "pivot" }],
    animation: [
      {
        name: "spin",
        duration: 30,
        playTimes: 0,
        bone: [
          {
            name: "pivot",
            rotateFrame: [
              { duration: 15, clockwise: 1, tweenEasing: 0 },
              { duration: 15, rotate: -90, tweenEasing: 0 },
            ],
          },
        ],
      },
    ],
  });
  const { app, part, world } = await spawn(documents);
  app.stepN(46);
  const pivot = world.get(part("pivot"), GlobalTransform2D);
  expect(pivot.a).toBeCloseTo(0.707107, 4);
  expect(pivot.b).toBeCloseTo(-0.707107, 4);
});

test("DragonBones rejects malformed mesh influences, incomplete matrices and invalid bake offsets", () => {
  const source = ARM.skin[0]!.slot[0]!.display[0]!;
  const read = (fields: object, offset = 0) =>
    importDragonBones({
      folder: "arm",
      bakeDeformationHz: 60,
      text: JSON.stringify({
        version: "5.5",
        frameRate: 30,
        armature: [
          {
            ...ARM,
            skin: [{ slot: [{ name: "sleeve", display: [{ ...source, ...fields }] }] }],
            animation: [
              {
                name: "bend",
                duration: 30,
                ffd: [{ slot: "sleeve", name: "sleeve", frame: [{ offset, vertices: [2] }] }],
              },
            ],
          },
        ],
      }),
    });
  for (const fields of [
    { weights: [5, 0, 1] },
    { weights: [1, 99, 1] },
    { slotPose: [1, 0] },
    { bonePose: [7, 1, 0, 0, 1, 0, 0] },
    { triangles: [0, 1, 2, 3] },
  ]) {
    expect(() => read(fields)).toThrow(/arm.*sleeve/);
  }
  expect(() => read({}, 8)).toThrow(/bend.*sleeve.*invalid deform offsets/);
});

test("DragonBones reports unrepresentable channels at their source locations", () => {
  const { issues } = importArm({
    name: "arm",
    bone: [{ name: "base", transform: { rotate: 10, skew: 0.1 } }],
    slot: [{ name: "badge", parent: "base", blendMode: "overlay", color: { rO: 3 } }],
    skin: [
      { slot: [{ name: "badge", display: [{ name: "badge" }, { type: 3, name: "hitbox" }] }] },
    ],
    animation: [
      {
        name: "walk",
        duration: 15,
        bone: [{ name: "base", rotateFrame: [{ skew: 180 }] }],
        slot: [{ name: "badge", scale: 2, colorFrame: [{ value: { aM: 150 } }] }],
        frame: [{ actions: [{ type: "frame", name: "step", ints: [7] }] }],
      },
    ],
  });
  const report = issues.map(({ where, message }) => where + " " + message).join("\n");
  expect(report).toMatch(/bone "base".*0.1 degrees/);
  expect(report).toMatch(/slot "badge".*overlay/);
  expect(report).toMatch(/slot "badge".*colour offsets/);
  expect(report).toMatch(/slot "badge".*hitbox.*bounds/);
  expect(report).toMatch(/walk.*base.*skew/);
  expect(report).toMatch(/walk.*badge.*scale/);
  expect(report).toMatch(/walk.*badge.*clamp/);
  expect(report).toMatch(/walk.*step.*payload/);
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
