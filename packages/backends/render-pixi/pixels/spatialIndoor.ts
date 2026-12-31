import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D, LocalCamera } from "@takten/camera";
import {
  Cutaway3D,
  Environment3D,
  Fog3D,
  Interior3D,
  Light3D,
  Opening3D,
  Primitive3D,
  Sky3D,
  Surface3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { RenderTarget2D, targetTexture } from "@takten/render";
import { addTransform3D } from "@takten/transform";
import { Effect } from "effect";

import { check, close, shots } from "./report";
import { makeApp } from "./scene";

export async function spatialIndoor() {
  await texturedRoom();
  await hemisphere();
  await bakedSun();
  await firstInterior();
  await openings();
  await travelling();
  await budgets();
  await fixtures();
  await views();
}

async function hemisphere() {
  const s = await makeApp(128, 64, {
    graphics3D: "presentation",
    presentationEntities: 12,
    aa: "off",
  });
  const world = s.app.presentation;
  try {
    const eye = world.spawn();
    const target = targetTexture(s.assets, "daylight");
    addTransform3D(world, eye, { z: 3 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2, order: -1 });
    world.add(eye, RenderTarget2D, { texture: target, width: 128, height: 64, clearAlpha: 0 });
    world.add(eye, Fog3D, { color: 0x00ff00, start: 4, density: 1 });
    const light = world.spawn();
    addTransform3D(world, light, { qx: Math.SQRT1_2, qw: Math.SQRT1_2 });
    world.add(light, Light3D, {
      kind: "hemisphere",
      color: 0xff0000,
      groundColor: 0x0000ff,
      intensity: 2,
    });
    for (const x of [-1, 1]) {
      const card = world.spawn();
      addTransform3D(world, card, { x, qy: x > 0 ? 1 : 0, qw: x > 0 ? 0 : 1 });
      world.add(card, Primitive3D, { kind: "plane" });
      world.add(card, Surface3D, { side: "double" });
    }
    s.world.setField(s.camera, Camera2D, "clearColor", 0x008000);
    s.sprite("target:daylight", 64, 32, 64, 64);
    await Effect.runPromise(s.assets.whenLoaded());
    const read = async () => {
      s.frame();
      const image = await s.pixels();
      return [image.at(32, 32), image.at(64, 32), image.at(96, 32)];
    };
    const above = await read();
    addTransform3D(world, light, { qx: -Math.SQRT1_2 });
    const below = await read();
    check(
      "rotating the hemisphere swaps sky and ground while empty fogged pixels preserve clear alpha",
      above[0]![0]! > 150 &&
        above[0]![2]! < 5 &&
        below[0]![2]! > 150 &&
        below[0]![0]! < 5 &&
        close(above, [above[0]!, [0, 128, 0], above[0]!]) &&
        close(below, [below[0]!, [0, 128, 0], below[0]!]),
      { above, below },
    );
  } finally {
    s.dispose();
  }
}

async function texturedRoom() {
  const s = await makeApp(192, 96, {
    graphics3D: "presentation",
    presentationEntities: 32,
    aa: "off",
  });
  const { app, assets, render } = s;
  const world = app.presentation;
  const { spatial } = render;
  if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
  try {
    s.world.remove(s.camera, Camera2D);
    const cameras = [false, true].map((inside) => {
      const eye = world.spawn();
      addTransform3D(world, eye, { z: inside ? 1.5 : 5 });
      world.add(eye, Camera3D, {
        projection: "orthographic",
        height: 3,
        viewportWidth: 0.5,
        viewportX: inside ? 0.5 : 0,
      });
      return eye;
    });
    const zone = world.spawn();
    addTransform3D(world, zone, { scaleX: 4, scaleY: 4, scaleZ: 4 });
    const texture = assets.texture("frame");
    const normalMap = assets.texture("level");
    const emissiveMap = assets.texture("white");
    const wall = (x: number, y: number, z: number) => {
      const id = world.spawn();
      addTransform3D(world, id, {
        x,
        y,
        z,
        scaleX: x ? 0.2 : 4.1,
        scaleY: y ? 0.2 : 4.1,
        scaleZ: z ? 0.2 : 4.1,
      });
      world.add(id, Primitive3D);
      world.add(id, Surface3D, { texture, normalMap, emissiveMap, emissive: 0xff0000 });
      return id;
    };
    const front = wall(0, 0, 2);
    const roof = wall(0, 2, 0);
    world.add(zone, Interior3D, {
      left: wall(-2, 0, 0),
      right: wall(2, 0, 0),
      bottom: wall(0, -2, 0),
      top: roof,
      back: wall(0, 0, -2),
      front,
    });
    const door = world.spawn();
    world.add(door, Opening3D, { from: zone, face: "back", width: 0.25 });
    const prop = world.spawn();
    addTransform3D(world, prop);
    world.add(prop, Primitive3D);
    world.add(prop, Surface3D, { kind: "basic", color: 0x00ff00 });
    world.add(prop, VisibilityRange3D, { zone });
    const lamp = world.spawn();
    addTransform3D(world, lamp);
    world.add(lamp, Light3D, { kind: "point", range: 1 });
    world.add(lamp, VisibilityRange3D, { zone });
    await Effect.runPromise(assets.whenLoaded());
    const sample = async (name: string, hidden: number, expected: typeof prop) => {
      render.requestFrameDiagnostic(undefined, {});
      s.frame();
      const work = render.consumeFrameDiagnostic()!.spatial!.views;
      const image = await s.pixels();
      const owners = [];
      for (const id of cameras) {
        const view = render.displayedViews.find((v) => v.camera === id);
        if (view?.kind !== "3d") throw new Error("missing interior view");
        const pick = await spatial.pick(view, view.viewport.x + 48, 48);
        owners.push(pick.kind === "hit" ? pick.entity : pick.kind);
      }
      const exterior = work.find((v) => v.camera === cameras[0]);
      const interior = work.find((v) => v.camera === cameras[1]);
      const light = (view: typeof exterior) =>
        view?.lighting?.lights.find((row) => row.entity === lamp)?.decision;
      const colors = [image.at(48, 48), image.at(144, 48)];
      check(
        name,
        exterior?.selection?.hiddenInteriors === hidden &&
          interior?.selection?.hiddenInteriors === 0 &&
          light(exterior) === (hidden ? "interior" : "admitted") &&
          light(interior) === "admitted" &&
          owners[0] === expected &&
          owners[1] === prop &&
          colors[0]![expected === prop ? 1 : 0]! > 200 &&
          colors[1]![1]! > 200,
        {
          colors,
          owners,
          hidden: work.map((v) => v.selection?.hiddenInteriors),
          lights: work.map(light),
        },
      );
      return image.all();
    };
    const sealed = await sample(
      "textured walls omit only the exterior view's concealed prop",
      1,
      front,
    );
    world.setField(cameras[0]!, Camera3D, "order", 1);
    world.setField(door, Opening3D, "face", "front");
    const admitted = await sample("turning the opening towards the view admits the room", 0, front);
    const difference = sealed.findIndex((v, i) => v !== admitted[i]);
    check(
      "the sealed picture matches the same views with the room admitted at every pixel",
      difference === -1,
      { difference },
    );
    world.remove(door, Opening3D);
    addTransform3D(world, cameras[0]!, { y: 5, z: 0, qx: -Math.SQRT1_2, qw: Math.SQRT1_2 });
    await sample("an overhead view rejects the occupied room and picks its roof", 1, roof);
    addTransform3D(world, cameras[0]!, { y: 0, z: 5, qx: 0, qw: 1 });
    world.add(door, Opening3D, { from: zone, face: "back", width: 0.25 });
    world.setField(front, Surface3D, "alphaMode", "mask");
    await sample("a masked wall exposes the displayed and picked prop", 0, prop);
    world.setField(front, Surface3D, "alphaMode", "opaque");
    world.add(front, Cutaway3D, { group: 1, mode: "clip", feather: 0 });
    spatial.setCutaway(
      { world: "presentation", entity: cameras[0]!, seat: 0 },
      { at: { x: 0, y: 0, z: 0 }, groups: 1, radiusPixels: 12, fadeSeconds: 0 },
    );
    await sample("a cutaway admits the room outside the declared doorway", 0, prop);
  } finally {
    s.dispose();
  }
}

async function bakedSun() {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const s = await makeApp(256, 128, {
    graphics3D: "presentation",
    presentationEntities: 12,
    published,
  });
  const { render } = s;
  const world = s.app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    const overhead = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };
    const camera = world.spawn();
    addTransform3D(world, camera, { ...overhead, y: 10 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 4 });
    world.add(camera, Environment3D, { toneMapping: "linear" });
    const image = s.assets.texture("roof.layers.png");
    await Effect.runPromise(s.assets.whenLoaded([image]));
    for (const color of [0x00ff00, 0xff0000]) {
      const light = world.spawn();
      addTransform3D(world, light, { ...overhead, y: 6 });
      const sun = color === 0xff0000;
      world.add(light, Light3D, {
        kind: "directional",
        color,
        intensity: 2,
        castShadow: sun,
        bakedShadow: sun ? image : 0,
      });
    }
    // Only the bake has a roof over the left receiver. A live-only map sees a clear sky.
    for (const x of [-2, 2]) {
      const panel = world.spawn();
      addTransform3D(world, panel, { ...overhead, x, scaleX: 4, scaleY: 4 });
      world.add(panel, Primitive3D, { kind: "plane", receiveShadow: true });
      world.add(panel, Surface3D, { emissive: 0x000040 });
    }
    render.setQuality("high");
    const sample = async (name: string, distance: number) => {
      s.app.get(LocalCamera).presentation.setRange3D(camera, {
        far: 100,
        horizonStart: 80,
        horizonEnd: 100,
        shadowFadeStart: distance - 4,
        shadowDistance: distance,
        shadowStrength: 1,
      });
      s.frame();
      const frame = await s.pixels();
      shots["roof-" + name] = frame.png;
      return [frame.at(64, 64), frame.at(192, 64)];
    };
    const far = await sample("far", 8);
    const mid = await sample("mid", 12);
    const near = await sample("near", 16);
    const lit = near[1]!;
    const shaded = [0, lit[1]!, lit[2]!];
    check(
      "a baked roof only masks its own sun and fades into live visibility",
      lit[0]! > 120 &&
        lit[1]! > 120 &&
        lit[2]! > 20 &&
        close(far, [shaded, lit]) &&
        close(near, [lit, lit]) &&
        close(mid, [[mid[0]![0]!, lit[1]!, lit[2]!], lit]) &&
        mid[0]![0]! > 40 &&
        mid[0]![0]! < lit[0]! - 20,
      { far, mid, near },
    );
    const roof = world.spawn();
    addTransform3D(world, roof, { x: -2, y: 1, scaleX: 2, scaleY: 0.2, scaleZ: 2 });
    world.add(roof, Primitive3D, { kind: "box", castShadow: true });
    world.add(roof, VisibilityRange3D, { shadowOnly: true });
    const liveRoof = await sample("live", 16);
    const overlap = await sample("overlap", 12);
    check(
      "a roof in both shadow maps stays fully shaded at the midpoint of the fade",
      close(liveRoof, [shaded, lit]) && close(overlap, [shaded, lit]),
      { liveRoof, overlap, shaded },
    );
    world.destroyImmediate(roof);
    render.setQuality("low");
    const low = await sample("low", 16);
    world.set(camera, Environment3D, { shadows: false });
    const off = await sample("off", 16);
    check(
      "the field survives loss of the live map and respects a shadow-free view",
      close(low, [shaded, lit]) && close(off, [lit, lit]),
      { low, off },
    );
  } finally {
    s.dispose();
  }
}

async function openings() {
  const s = await makeApp(480, 240, { graphics3D: true, presentationEntities: 64 });
  const { world, render } = s;
  const rooms = s.app.presentation;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 7 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 6 });
    const sky = world.spawn();
    addTransform3D(world, sky, { y: 3 });
    world.add(sky, Light3D, { kind: "hemisphere", intensity: 2, groundColor: 0xffffff });
    const panel = world.spawn();
    addTransform3D(world, panel, { scaleX: 12, scaleY: 6 });
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D);

    // The back wall lies exactly on the box face. Its front normal faces into the room.
    const room = rooms.spawn();
    addTransform3D(rooms, room, { z: 1, scaleX: 8, scaleY: 4, scaleZ: 2 });
    rooms.add(room, Interior3D, { skyVisibility: 0.18 });
    const door = rooms.spawn();
    rooms.add(door, Opening3D, { from: room, face: "left", width: 0.25 });
    await Effect.runPromise(render.prepare());
    s.frame();
    const first = await s.pixels();
    shots["indoor-opening"] = first.png;
    const samples = [40, 88, 130, 240, 380, 440].map((x) => first.at(x, 120)[0]!);
    const [outside, sill, middle, inside, wall, street] = samples;
    check(
      "one receiver follows the room boundary and the falloff from an exterior door",
      outside! > 150 &&
        Math.abs(sill! - outside!) < 6 &&
        sill! > middle! + 25 &&
        middle! > inside! + 25 &&
        Math.abs(inside! - 95) < 5 &&
        Math.abs(wall! - inside!) < 3 &&
        Math.abs(street! - outside!) < 3,
      samples,
    );

    const outdoor = first.at(40, 120);
    const indoor = first.at(240, 120);
    const facade = rooms.spawn();
    addTransform3D(rooms, facade, { x: 2.5, z: 2 });
    rooms.add(facade, Primitive3D, { kind: "plane" });
    rooms.add(facade, Surface3D);
    const highWindow = rooms.spawn();
    rooms.add(highWindow, Opening3D, {
      from: room,
      face: "back",
      u: -0.125,
      v: 0.25,
      width: 0.125,
      height: 0.125,
      skyReach: 0.55,
    });
    s.frame();
    const window = await s.pixels();
    const across = [
      window.at(200, 80),
      window.at(200, 120),
      window.at(250, 80),
      window.at(340, 120),
    ];
    check(
      "a high window follows both local axes and an outward wall face keeps its sky",
      close(across, [outdoor, indoor, indoor, outdoor]),
      across,
    );
    rooms.destroyImmediate(highWindow);
    rooms.destroyImmediate(facade);

    const darker = rooms.spawn();
    addTransform3D(rooms, darker, { z: 1, scaleX: 2, scaleY: 2, scaleZ: 2 });
    rooms.add(darker, Interior3D, { skyVisibility: 0.03 });
    const second = rooms.spawn();
    rooms.add(second, Opening3D, { from: room, face: "left", width: 0.25 });
    s.frame();
    const overlapping = await s.pixels();
    const overlap = [overlapping.at(240, 120), overlapping.at(130, 120)];
    rooms.set(door, Opening3D, { to: darker });
    rooms.set(second, Opening3D, { skyReach: 0 });
    s.frame();
    const shut = await s.pixels();
    check(
      "overlapping rooms take the minimum, openings take the maximum and an internal passage admits no sky",
      overlap[0]![0]! < inside! - 40 &&
        Math.abs(overlap[1]![0]! - middle!) < 3 &&
        Math.abs(shut.at(88, 120)[0]! - inside!) < 3,
      [...overlap, shut.at(88, 120)],
    );

    addTransform3D(rooms, room, { qz: Math.SQRT1_2, qw: Math.SQRT1_2 });
    const actors = [-3, 1.5].map((x) => {
      const id = rooms.spawn();
      addTransform3D(rooms, id, { x, z: 1 });
      rooms.add(id, Primitive3D);
      rooms.add(id, Surface3D, { color: 0x40ff80 });
      rooms.add(id, VisibilityRange3D);
      return id;
    });
    s.frame();
    const before = await s.pixels();
    const bright = before.at(120, 120);
    const shaded = before.at(300, 120);
    addTransform3D(rooms, actors[0]!, { x: -2 });
    render.requestFrameDiagnostic();
    s.frame();
    const batches = render.consumeFrameDiagnostic()!.spatial!.views[0]!.batches;
    const crossing = await s.pixels();
    shots["indoor-instances"] = crossing.png;
    const colors = [150, 170, 300].map((x) => crossing.at(x, 120));
    check(
      "a moving instance crosses a rotated boundary within a single draw",
      !!batches?.some((batch) => batch.instances === 2 && batch.draws === 1) &&
        colors.every(([r]) => r! < 65) &&
        close(colors, [bright, shaded, shaded]) &&
        colors[0]![1]! > colors[1]![1]! + 85,
      { colors, batches },
    );
  } finally {
    s.dispose();
  }
}

async function travelling() {
  const s = await makeApp(128, 96, {
    graphics3D: "presentation",
    presentationEntities: 32,
    aa: "auto",
  });
  const { render, app } = s;
  const world = app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { x: -10, z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 3 });
    const prop = world.spawn();
    addTransform3D(world, prop, { x: -10 });
    world.add(prop, Primitive3D);
    world.add(prop, Surface3D);
    const sky = world.spawn();
    addTransform3D(world, sky);
    world.add(sky, Light3D, { intensity: 2 });
    const room = world.spawn();
    addTransform3D(world, room, { scaleX: 4, scaleY: 3, scaleZ: 3 });
    world.add(room, Interior3D, { skyVisibility: 0.18 });
    await Effect.runPromise(render.prepare("startup"));
    const samples = [];
    for (const [x, skyVisibility] of [
      [-10, 0.18],
      [-3, 0.18],
      [0, 0.18],
      [3, 0.18],
      [10, 0.18],
      [0, 0.18],
      [0, 1],
      [0, 0.18],
    ] as const) {
      world.set(room, Interior3D, { skyVisibility });
      addTransform3D(world, camera, { x });
      addTransform3D(world, prop, { x });
      render.requestFrameDiagnostic();
      app.frame(0);
      const compiled = render.consumeFrameDiagnostic()!.stats.programsCompiled;
      const red = (await s.pixels()).at(64, 48)[0]!;
      samples.push({ x, skyVisibility, red, compiled });
    }
    check(
      "a prepared camera and receiver enter and leave a previously unseen room without compiling",
      samples.every(
        ({ x, skyVisibility, red, compiled }) =>
          compiled === 0 && (x === 0 && skyVisibility < 1 ? Math.abs(red - 95) < 4 : red > 200),
      ),
      samples,
    );
  } finally {
    s.dispose();
  }
}

async function firstInterior() {
  const s = await makeApp(128, 96, { graphics3D: "presentation", presentationEntities: 16 });
  const { app, render } = s;
  const world = app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 3 });
    const prop = world.spawn();
    addTransform3D(world, prop);
    world.add(prop, Primitive3D);
    world.add(prop, Surface3D);
    const sky = world.spawn();
    addTransform3D(world, sky, { y: 3 });
    world.add(sky, Light3D, { kind: "hemisphere", intensity: 2, groundColor: 0xffffff });
    s.frame();
    const base = (await s.pixels()).at(64, 48)[0]!;
    const bulb = world.spawn();
    addTransform3D(world, bulb, { z: 2 });
    world.add(bulb, Light3D, { kind: "point", intensity: 3, range: 5 });
    await Effect.runPromise(render.prepare());
    render.requestFrameDiagnostic();
    s.frame();
    const lit = render.consumeFrameDiagnostic()!.stats.programsCompiled;
    const litRed = (await s.pixels()).at(64, 48)[0]!;
    check(
      "adding a prepared point light to a hemisphere reuses the warmed program",
      litRed > base + 10 && lit === 0,
      { base, litRed, lit },
    );
    const { spatial, views } = render;
    const view = views[0];
    if (spatial.kind !== "rendered" || view?.kind !== "3d") throw new Error("Missing 3D view");
    world.remove(bulb, Light3D);
    const room = world.spawn();
    addTransform3D(world, room, { scaleX: 4, scaleY: 3, scaleZ: 3 });
    world.add(room, Interior3D, { skyVisibility: 0.18 });
    addTransform3D(world, prop, { x: 1 });
    await Effect.runPromise(render.prepare());
    const prior = await spatial.pick(view, 64, 48);
    render.requestFrameDiagnostic();
    app.frame(0);
    const compiled = render.consumeFrameDiagnostic()!.stats.programsCompiled;
    const red = (await s.pixels()).at(96, 48)[0]!;
    const next = await spatial.pick(view, 64, 48);
    check(
      "preparing the first room preserves the displayed pick and warms the new lighting layout",
      prior.kind === "hit" &&
        prior.entity === prop &&
        next.kind === "miss" &&
        Math.abs(red - 95) < 4 &&
        compiled === 0,
      { prior: prior.kind, next: next.kind, red, compiled },
    );
    world.remove(sky, Light3D);
    world.remove(room, Interior3D);
    addTransform3D(world, bulb, { x: 1, z: 2 });
    world.add(bulb, Light3D, { kind: "point", intensity: 3, range: 5 });
    await Effect.runPromise(render.prepare());
    render.requestFrameDiagnostic();
    s.frame();
    const first = render.consumeFrameDiagnostic()!.stats.programsCompiled;
    const active = (await s.pixels()).at(96, 48)[0]!;
    world.set(bulb, Light3D, { intensity: 0 });
    s.frame();
    const off = (await s.pixels()).at(96, 48)[0]!;
    check(
      "a prepared fixture without a room or sky reads the displayed light's intensity",
      active > 110 && off < 4 && first === 0,
      { active, off, first },
    );
  } finally {
    s.dispose();
  }
}

async function fixtures() {
  const s = await makeApp(320, 80, { graphics3D: "presentation", presentationEntities: 16 });
  const world = s.app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 5 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 1.2 });
    const room = world.spawn();
    addTransform3D(world, room, { scaleX: 5, scaleY: 2, scaleZ: 2 });
    world.add(room, Interior3D);
    for (const [i, surface] of (
      [
        { color: 0xbfbfbf },
        { color: 0, metalness: 1, emissive: 0xffa734 },
        { kind: "basic", color: 0x40a0ff },
        { alphaMode: "blend", opacity: 0.5 },
      ] as const
    ).entries()) {
      const id = world.spawn();
      addTransform3D(world, id, { x: (i - 1.5) * 1.2 });
      world.add(id, Primitive3D, { kind: "plane" });
      world.add(id, Surface3D, surface);
    }
    const light = world.spawn();
    addTransform3D(world, light, { z: 3 });
    world.add(light, Light3D);
    const sample = async (skyVisibility: number) => {
      world.set(room, Interior3D, { skyVisibility });
      s.frame();
      const image = await s.pixels();
      return [40, 120, 200, 280].map((x) => image.at(x, 40));
    };
    for (const kind of ["ambient", "directional", "point", "spot"] as const) {
      world.set(light, Light3D, { kind, intensity: kind === "point" || kind === "spot" ? 20 : 2 });
      const reference = await sample(1);
      const occluded = await sample(0);
      const direct = kind === "ambient" ? [0, 0, 0] : reference[0]!;
      const blend = kind === "ambient" ? [0, 0, 0] : reference[3]!;
      check(
        `indoor sky visibility isolates ${kind} lighting, emission and unlit surfaces`,
        reference.every((color) => Math.max(...color) > 60) &&
          close(occluded, [direct, reference[1]!, reference[2]!, blend]),
        { reference, occluded },
      );
    }
  } finally {
    s.dispose();
  }
}

async function views() {
  const s = await makeApp(384, 96, {
    graphics3D: "presentation",
    presentationEntities: 32,
    published: { files: { sky: "sky.png" }, regions: {} },
    images() {
      return { data: new Uint8ClampedArray(128 * 64 * 4).fill(220), width: 128, height: 64 };
    },
  });
  const world = s.app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    const image = s.assets.texture("sky");
    const rooms = [];
    const cameras = [];
    for (const [index, center] of [-6, 6].entries()) {
      const camera = world.spawn();
      cameras.push(camera);
      addTransform3D(world, camera, { x: center, z: 5 });
      world.add(camera, Camera3D, {
        fovY: 2 * Math.atan(1 / 5),
        viewportX: index / 2,
        viewportWidth: 0.5,
      });
      world.add(camera, Sky3D, { image, intensity: index ? 1 : 0.5 });
      world.add(camera, Fog3D, { mode: "combined", density: 0.0036, start: 34, falloff: 0.019 });
      world.add(camera, Environment3D, { image, toneMapping: "linear" });
      const room = world.spawn();
      rooms.push(room);
      addTransform3D(world, room, { x: center, scaleX: 5, scaleY: 2, scaleZ: 2 });
      world.add(room, Interior3D, { skyVisibility: index ? 0.8 : 0 });
      for (const i of [-1, 0, 1]) {
        const id = world.spawn();
        addTransform3D(world, id, { x: center + i * (4 / 3) });
        world.add(id, Primitive3D, { kind: "sphere" });
        world.add(id, Surface3D, {
          kind: "physical",
          color: i > 0 ? 0 : 0xffffff,
          roughness: i < 0 ? 1 : 0.12,
          metalness: i < 0 ? 0 : 1,
          clearcoat: i > 0 ? 1 : 0,
        });
      }
    }
    await Effect.runPromise(s.assets.whenLoaded());
    await Effect.runPromise(s.render.prepare());
    const sample = async () => {
      s.frame();
      const frame = await s.pixels();
      return { frame, colors: [32, 96, 160, 224, 288, 352].map((x) => frame.at(x, 48)) };
    };
    const initial = await sample();
    shots["indoor-ibl"] = initial.frame.png;
    const panorama = [initial.frame.at(96, 12), initial.frame.at(288, 12)];
    check(
      "a sky panorama with height fog keeps its intensity over both interiors",
      close(panorama, [
        [161, 161, 161],
        [220, 220, 220],
      ]),
      panorama,
    );
    const { colors } = initial;
    check(
      "prepared split views independently shade diffuse IBL, metal and clearcoat",
      colors.slice(0, 3).every((color) => Math.max(...color) < 3) &&
        colors.slice(3).every((color) => Math.min(...color) > 25),
      colors,
    );
    world.set(cameras[0]!, Camera3D, { order: 1 });
    s.render.setQuality("low");
    await s.loseGpu();
    const restored = await sample();
    check(
      "the first restored frame preserves both sky masks",
      close(colors, restored.colors),
      restored.colors,
    );
    world.set(rooms[0]!, Interior3D, { skyVisibility: 0.8 });
    world.set(rooms[1]!, Interior3D, { skyVisibility: 0 });
    const swapped = await sample();
    check(
      "shared material variants read current room data after recovery",
      close(swapped.colors, [...colors.slice(3), ...colors.slice(0, 3)]),
      swapped.colors,
    );
  } finally {
    s.dispose();
  }
}

async function budgets() {
  const s = await makeApp(440, 80, { graphics3D: "presentation", presentationEntities: 512 });
  const world = s.app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { x: 0.01, z: 7 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const sky = world.spawn();
    addTransform3D(world, sky);
    world.add(sky, Light3D, { intensity: 2 });
    const panel = world.spawn();
    addTransform3D(world, panel, { scaleX: 11, scaleY: 2 });
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D);
    for (let i = 0; i < 350; i++) {
      const id = world.spawn();
      addTransform3D(world, id, { x: 6.5 + i, z: 6 });
      world.add(id, Interior3D, { skyVisibility: 0 });
    }
    const centers = [0, 1, -1, 2, -2, 3, -3, 4, -4];
    for (const x of centers.toReversed()) {
      const id = world.spawn();
      addTransform3D(world, id, { x, z: 1, scaleX: 0.9, scaleY: 2, scaleZ: 2 });
      world.add(id, Interior3D, { skyVisibility: 0.18 });
      // Only the eighth closest opening reaches the panel, just above its midpoint.
      for (let i = 0; i < 8; i++) {
        world.add(world.spawn(), Opening3D, {
          from: id,
          face: i ? "front" : "back",
          v: 0.25,
          height: 0.1,
          skyReach: 0.25,
        });
      }
    }
    for (const [tier, count, lit] of [
      ["high", 8, 4],
      ["low", 2, 1],
      ["medium", 4, 2],
    ] as const) {
      s.render.setQuality(tier);
      s.frame();
      const frame = await s.pixels();
      const samples = centers.map((x) => [
        frame.at(220 + x * 40, 40)[0]!,
        frame.at(220 + x * 40, 20)[0]!,
      ]);
      check(
        `${tier} admits the nearest ${count} rooms with full opening coverage for ${lit}`,
        samples.every(
          ([mid, top], i) => mid! < 125 === i < count && top! < 125 === (i >= lit && i < count),
        ),
        samples,
      );
    }
  } finally {
    s.dispose();
  }
}
