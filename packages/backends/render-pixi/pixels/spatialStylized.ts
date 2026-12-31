import { Camera2D, Camera3D } from "@takten/camera";
import {
  Cutaway3D,
  Decal3D,
  Environment3D,
  Ink3D,
  Interior3D,
  Light3D,
  Opening3D,
  Primitive3D,
  Silhouette3D,
  Surface3D,
  WeatherSurface3D,
} from "@takten/graphics3d";
import { Bloom } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { gpuCaps } from "../src/gpuCaps";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

const options = {
  graphics3D: true,
  aa: "off",
  deband: false,
  presentationEntities: 32,
} as const;

export async function spatialWeather() {
  const width = 320,
    height = 160;
  const s = await makeApp(width, height, { ...options, graphics3D: "presentation" });
  const {
    render,
    app: { presentation: world },
  } = s;
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const down = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };
    const eye = world.spawn();
    addTransform3D(world, eye, { ...down, y: 6 });
    world.add(eye, Camera3D, {
      projection: "orthographic",
      height: 4,
      far: 20,
      clearColor: 0x151525,
    });
    world.add(eye, Environment3D, { toneMapping: "linear" });
    world.add(eye, Ink3D, { opacity: 0.5 });
    const sun = world.spawn();
    addTransform3D(world, sun, { qx: -0.5, qw: Math.sqrt(0.75) });
    world.add(sun, Light3D, { kind: "ambient", intensity: Math.PI });
    const tiles = [-3, -1, 1, 3, -3, -1, 1, 3].map((x, index) => {
      const tile = world.spawn();
      const up = index === 6 ? 0.675 : index === 7 ? 0.2 : 1;
      const rotation = -Math.asin(up) / 2;
      addTransform3D(world, tile, {
        x,
        z: index < 4 ? -1 : 1,
        qx: Math.sin(rotation),
        qw: Math.cos(rotation),
        scaleX: 1.8,
        scaleY: 1.8,
      });
      world.add(tile, Primitive3D, { kind: "plane" });
      world.add(tile, Surface3D, {
        kind: index === 2 ? "physical" : index === 5 ? "toon" : "standard",
        shadowTint: 0,
        specularStep: 1,
        color: 0x999999,
        roughness: index === 1 ? 0.2 : 1,
        metalness: index === 2 ? 1 : 0,
        weatherMask: index === 4 ? 0 : index === 5 ? 0.5 : 1,
      });
      return tile;
    });
    const room = world.spawn();
    addTransform3D(world, room, { x: 3, y: 0.5, z: -1, scaleX: 1.8, scaleZ: 1.8 });
    world.add(room, Interior3D);
    const draw = async (name: string) => {
      s.frame();
      const image = await s.pixels("display");
      shots["weather-" + name] = image.png;
      return tiles.map((_, i) => image.at(40 + 80 * (i % 4), i < 4 ? 40 : 120));
    };
    await Effect.runPromise(render.prepare("startup"));
    const dry = await draw("dry");
    // The masked panel is a hand-authored reference for linear absorption.
    // Both panels pass through the same roughness-dependent ambient BRDF.
    world.add(eye, WeatherSurface3D, { wetness: 0.5, puddleNoiseScale: 0.001 });
    world.set(tiles[4]!, Surface3D, { color: 0x7f7f7f, roughness: 0.63 });
    const half = await draw("damp");
    world.setField(eye, WeatherSurface3D, "wetness", 1);
    world.set(tiles[4]!, Surface3D, { color: 0x5b5b5b, roughness: 0.26 });
    const wet = await draw("wet");
    check(
      "porous stone absorbs water in linear light while polished and sheltered panels stay dry",
      close([half[0]!, wet[0]!, wet[5]!], [half[4]!, wet[4]!, half[4]!]) &&
        half[0]![0]! < dry[0]![0]! - 15 &&
        wet[0]![0]! < half[0]![0]! - 20 &&
        [1, 3].every((i) => close([dry[i]!], [wet[i]!])),
      { dry, half, wet },
    );

    world.set(tiles[4]!, Surface3D, { color: 0x999999, roughness: 1 });
    world.set(eye, WeatherSurface3D, {
      wetness: 0,
      snow: 1,
      snowColor: 0x80dfff,
      puddleNoiseScale: 0.25,
    });
    const snow = await draw("snow");
    check(
      "snow settles on exposed tops, softens on a slope, and skips a steep wall and closed room",
      snow[0]![2]! > 240 &&
        snow[2]![2]! > 240 &&
        [3, 4, 7].every((i) => close([snow[i]!], [dry[i]!])) &&
        [5, 6].every((i) => snow[i]![2]! > 193 && snow[i]![2]! < 220),
      snow,
    );
    const window = world.spawn();
    world.add(window, Opening3D, { from: room, face: "left", skyReach: 2 });
    const open = await draw("opening");
    check(
      "an exterior opening admits snow with distance falloff in a fully sky-lit room",
      open[3]![2]! > snow[3]![2]! + 25 && open[3]![2]! < open[0]![2]! - 20,
      { closed: snow[3], open: open[3], outside: open[0] },
    );
    world.remove(window, Opening3D);
    world.set(eye, WeatherSurface3D, { snowSlopeStart: 0.7, snowSlopeEnd: 0.9 });
    const steeper = await draw("slope");
    check(
      "changing the snow threshold clears a sloped face without changing the level floor",
      close([steeper[6]!, steeper[0]!], [dry[6]!, snow[0]!]),
      steeper,
    );

    world.set(sun, Light3D, { kind: "directional", intensity: 2.5 });
    world.set(eye, WeatherSurface3D, { snow: 0 });
    const bare = await draw("sun");
    world.set(eye, WeatherSurface3D, { wetness: 0.5 });
    const damp = await draw("sun-damp");
    check(
      "a metallic panel keeps its direct reflection while the neighboring dielectric darkens",
      bare[2]![0]! > 30 && close([damp[2]!], [bare[2]!]) && damp[0]![0]! < bare[0]![0]! - 10,
      { bare, damp },
    );
    world.set(eye, WeatherSurface3D, { wetness: 0, snow: 0 });
    const cleared = await draw("clear");
    check("zero cover restores the original lit surfaces", close(cleared, bare), cleared);

    world.set(sun, Transform3D, down);
    world.setField(sun, Light3D, "intensity", 0.7);
    const matte = await draw("matte");
    world.setField(eye, WeatherSurface3D, "wetness", 1);
    const sheen = await draw("sheen");
    check(
      "a wet dielectric concentrates the reflected sun while the protected tile stays matte",
      sheen[0]![0]! > matte[0]![0]! + 50 && close([sheen[4]!], [matte[4]!]),
      { matte, sheen },
    );

    for (const tile of tiles.slice(1)) world.setField(tile, Primitive3D, "visible", false);
    world.setField(sun, Light3D, "intensity", 2.5);
    world.set(tiles[0]!, Transform3D, { x: 0, z: 0, scaleX: 8, scaleY: 4 });
    world.set(sun, Transform3D, { qx: -Math.sin(Math.PI * 0.22), qw: Math.cos(Math.PI * 0.22) });
    world.set(eye, WeatherSurface3D, { wetness: 1, rainRipples: 1, puddleNoiseScale: 1 });
    const rain = async (name: string) => {
      s.app.frame(0);
      const image = await s.pixels("display");
      shots["weather-" + name] = image.png;
      return image.all();
    };
    s.app.stepN(1);
    const drops = await rain("drops");
    const paused = await rain("paused");
    s.app.stepN(12);
    const later = await rain("later");
    let moved = 0,
      indoor = 0;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const offset = 4 * (x + y * width);
        if (Math.abs(later[offset]! - drops[offset]!) <= 8) continue;
        if (x > 250 && x < 310 && y > 10 && y < 70) indoor++;
        moved++;
      }
    check(
      "puddle rings animate with elapsed time and freeze under a roof and during a paused frame",
      moved > 300 && indoor === 0 && paused.every((v, i) => v === drops[i]),
      { moved, indoor },
    );
    world.setField(eye, WeatherSurface3D, "rainRipples", 0);
    const calm = await rain("calm");
    s.app.stepN(12);
    const still = await rain("still");
    check(
      "a wet puddle with zero rain stays still",
      still.every((v, i) => v === calm[i]),
      still[400],
    );

    world.set(sun, Light3D, { kind: "ambient", intensity: Math.PI });
    world.set(eye, Camera3D, { viewportWidth: 0.5 });
    world.set(eye, WeatherSurface3D, { wetness: 0, snow: 1, snowColor: 0xefa13d });
    const other = world.spawn();
    addTransform3D(world, other, { ...down, y: 6 });
    world.add(other, Camera3D, {
      projection: "orthographic",
      height: 4,
      far: 20,
      viewportX: 0.5,
      viewportWidth: 0.5,
    });
    world.add(other, WeatherSurface3D, { snow: 1, snowColor: 0x48cdff });
    const split = await draw("views");
    world.setField(eye, Camera3D, "order", 1);
    const reverse = await draw("reverse");
    check(
      "two cameras keep independent snow colors on the same surface in either draw order",
      split[0]![0]! > split[0]![2]! + 90 &&
        split[2]![2]! > split[2]![0]! + 90 &&
        close(split, reverse),
      { split, reverse },
    );
    world.remove(eye, WeatherSurface3D);
    const removed = await draw("removed");
    check(
      "removing the camera weather restores only its own view",
      close([removed[0]!, removed[2]!], [dry[0]!, split[2]!]),
      removed,
    );
  } finally {
    s.dispose();
  }
}

export async function spatialToon() {
  const s = await makeApp(256, 192, options);
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 6 });
    world.add(eye, Camera3D, {
      projection: "orthographic",
      height: 2.4,
      far: 16,
      clearColor: 0x171924,
    });
    world.add(eye, Environment3D, { toneMapping: "linear" });
    const sun = world.spawn();
    addTransform3D(world, sun, { z: 5 });
    world.add(sun, Light3D, { kind: "directional", intensity: Math.PI });
    const panel = (x: number, cosine: number) => {
      const id = world.spawn();
      const half = Math.acos(cosine) / 2;
      addTransform3D(world, id, {
        x,
        qy: Math.sin(half),
        qw: Math.cos(half),
        scaleX: 0.85 / cosine,
        scaleY: 1.5,
      });
      world.add(id, Primitive3D, { kind: "plane", receiveShadow: true });
      world.add(id, Surface3D, {
        kind: "toon",
        toonSteps: 3,
        specularStep: 1,
        shadowTint: 0x203060,
      });
      return id;
    };
    const dark = panel(-1, 0.18),
      mid = panel(0, 0.5),
      lit = panel(1, 0.92);
    const draw = async (name: string) => {
      s.frame();
      const image = await s.pixels("display");
      shots["toon-" + name] = image.png;
      return image;
    };
    const ramp = s.assets.texture("halves");
    const gold = s.assets.texture("yellow");
    const paint = s.assets.texture("white");
    await Effect.runPromise(s.assets.whenLoaded());
    await Effect.runPromise(render.prepare("startup"));
    const bands = await draw("steps");
    const values = [48, 128, 208].map((x) => bands.at(x, 96));
    check(
      "three toon bands resolve in linear light from the cool shadow to the lit face",
      close(values, [
        [32, 48, 96],
        [189, 190, 197],
        [255, 255, 255],
      ]),
      values,
    );
    world.set(dark, Surface3D, { shadowTint: 0x901020 });
    world.set(mid, Surface3D, { shadowTint: 0x10a030 });
    const tinted = await draw("tints");
    const tints = [48, 128, 208].map((x) => tinted.at(x, 96));
    check(
      "panels sharing the toon pipeline keep their own shadow tints",
      close([tints[0]!, tints[2]!], [[144, 16, 32], values[2]!]) &&
        tints[1]![1]! > tints[1]![0]! + 20,
      tints,
    );
    for (const id of [dark, mid, lit]) world.set(id, Surface3D, { rampMap: ramp, shadowTint: 0 });
    const mapped = await draw("ramp");
    const sampled = [48, 128, 208].map((x) => mapped.at(x, 96));
    check(
      "one horizontal color ramp replaces the procedural steps on every instance",
      close(
        [sampled[0]!, sampled[2]!],
        [
          [255, 0, 0],
          [0, 255, 0],
        ],
      ),
      sampled,
    );
    world.setField(dark, Surface3D, "rampMap", gold);
    world.setField(lit, Surface3D, "toonSteps", 4);
    const independent = await draw("ramps");
    const colors = [48, 128, 208].map((x) => independent.at(x, 96));
    check(
      "different sized ramps bind independently within a single view",
      close(colors, [[255, 255, 0], sampled[1]!, sampled[2]!]),
      colors,
    );
    world.set(dark, Surface3D, { rampMap: 0, rimColor: 0x00ffff, rimPower: 2 });
    const rim = await draw("rim");
    const fresnel = rim.at(48, 96);
    check(
      "a Fresnel rim lights the grazing face and leaves the other ramp bound",
      fresnel[0]! <= 2 &&
        fresnel[1]! > 209 &&
        fresnel[2]! > 209 &&
        close([rim.at(208, 96)], [sampled[2]!]),
      fresnel,
    );
    world.setField(dark, Primitive3D, "visible", false);
    world.setField(lit, Primitive3D, "visible", false);
    world.set(mid, Transform3D, { qy: 0, qw: 1, scaleX: 2.05, scaleY: 2.05, scaleZ: 2.05 });
    world.setField(mid, Primitive3D, "kind", "sphere");
    world.set(mid, Surface3D, {
      rampMap: 0,
      shadowTint: 0x203060,
      color: 0x383838,
      specularStep: 0.96,
    });
    const ball = await draw("lobe");
    const lobe = ball.all();
    const center = ball.at(128, 96);
    world.setField(mid, Surface3D, "hairAnisotropy", 1);
    const hair = await draw("hair");
    let changed = 0;
    hair.all().forEach((v, i) => {
      if (i % 4 === 0 && Math.abs(v - lobe[i]!) > 8) changed++;
    });
    check(
      "shifting the tangent highlight changes the specular band on a curved mesh",
      changed > 150,
      { changed, center, hair: hair.at(128, 96) },
    );
    world.setField(mid, Primitive3D, "kind", "plane");
    world.set(mid, Surface3D, { color: 0xffffff, hairAnisotropy: 0, specularStep: 1 });
    const caster = world.spawn();
    addTransform3D(world, caster, {
      x: 1 / Math.sqrt(3),
      z: 1,
      scaleX: 0.34,
      scaleY: 0.34,
      scaleZ: 0.18,
    });
    world.add(caster, Primitive3D, { kind: "box", castShadow: true });
    world.add(caster, Surface3D, { kind: "basic", color: 0x9b4337 });
    addTransform3D(world, sun, { z: 5, qy: Math.sin(Math.PI / 12), qw: Math.cos(Math.PI / 12) });
    world.set(sun, Light3D, { castShadow: true, shadowCascades: 3, shadowSize: 4, shadowFar: 20 });
    const shadow = await draw("cascades");
    const shaded = shadow.at(128, 96),
      side = shadow.at(91, 96);
    world.setField(caster, Primitive3D, "castShadow", false);
    const open = await draw("open");
    check(
      "the toon receiver keeps its shadow tint under cascaded directional occlusion",
      close(
        [shaded, open.at(128, 96)],
        [
          [32, 48, 96],
          [255, 255, 255],
        ],
      ) && close([side], [open.at(91, 96)]),
      { shadow: shaded, lit: open.at(128, 96), side },
    );
    const mark = world.spawn();
    addTransform3D(world, mark, { z: 0.1 });
    world.add(mark, Decal3D, { texture: paint, tint: 0x00ff00, width: 0.35, height: 0.35 });
    world.setField(caster, Primitive3D, "visible", false);
    world.set(sun, Light3D, { kind: "point", castShadow: false, intensity: 6, range: 8 });
    world.set(sun, Transform3D, { z: 2 });
    for (let i = 0; i < 16; i++) {
      const lamp = world.spawn();
      addTransform3D(world, lamp, {
        x: ((i % 4) - 1.5) * 0.5,
        y: (Math.floor(i / 4) - 1.5) * 0.5,
        z: 0.22,
      });
      world.add(lamp, Light3D, { kind: "point", intensity: 0.02, range: 0.55 });
    }
    world.set(eye, Environment3D, { localLights: "clustered", toneMapping: "aces" });
    const request = render.requestFrameDiagnostic(undefined, {});
    const clustered = await draw("clustered");
    const words = request.consume()!.spatial!.views[0]!.lighting?.clusters?.words;
    request.cancel();
    const green = clustered.at(128, 96),
      plain = clustered.at(96, 96);
    world.setField(eye, Environment3D, "localLights", "direct");
    const direct = await draw("direct");
    check(
      "a projected mark on a toon panel receives the same local light under clustered and direct ACES output",
      words === 1 &&
        green[1]! > green[0]! + 75 &&
        plain[0]! > 150 &&
        close([green, plain], [direct.at(128, 96), direct.at(96, 96)]),
      { words, green, plain, direct: direct.at(128, 96) },
    );
    const background = direct.at(214, 96);
    world.set(sun, Light3D, { kind: "directional", intensity: 4 * Math.PI });
    world.add(eye, Bloom, { threshold: 1, knee: 0, intensity: 0.45, spread: 0 });
    const glow = await draw("bloom");
    check(
      "an HDR toon band blooms beyond the receiver before tone mapping",
      glow.at(214, 96)[0]! > background[0]! + 20,
      { background, glow: glow.at(214, 96) },
    );
  } finally {
    s.dispose();
  }
}

export async function spatialInk() {
  const width = 192,
    height = 128;
  const s = await makeApp(width, height, options);
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, {
      projection: "orthographic",
      height: 2,
      far: 120,
      clearColor: 0xffffff,
    });
    const face = (x: number) => {
      const id = world.spawn();
      const yaw = (Math.sign(x) * Math.PI) / 6;
      addTransform3D(world, id, {
        x,
        qy: Math.sin(yaw / 2),
        qw: Math.cos(yaw / 2),
        scaleX: 1 / Math.cos(yaw),
        scaleY: 1.4,
      });
      world.add(id, Primitive3D, { kind: "plane" });
      world.add(id, Surface3D, { kind: "basic", color: 0xffffff });
      return id;
    };
    const left = face(-0.5),
      right = face(0.5);
    const draw = async (name: string) => {
      const request = render.requestFrameDiagnostic();
      s.frame();
      const report = request.consume()!;
      request.cancel();
      const image = await s.pixels("display");
      shots["ink-" + name] = image.png;
      return { pixels: image.all(), bytes: report.spatial!.views[0]!.targetBytes!.surface };
    };
    const off = await draw("off");
    world.add(eye, Ink3D, { color: 0x0000ff, depthThreshold: 1 });
    await Effect.runPromise(render.prepare("startup"));
    const crease = await draw("crease");
    const pixel = (x: number, y: number) => 4 * (x + width * y);
    const seam = pixel(95, 64),
      outer = pixel(31, 64);
    check(
      "ink resolves a normal-only crease and exterior depth edge while preserving each face",
      crease.pixels[seam]! < 5 &&
        crease.pixels[seam + 2]! > 250 &&
        crease.pixels[outer]! < 5 &&
        crease.pixels[pixel(93, 64)]! > 250 &&
        crease.pixels[pixel(99, 64)]! > 250 &&
        crease.bytes - off.bytes === width * height * 8,
      {
        seam: crease.pixels.slice(seam, seam + 4),
        edge: crease.pixels[outer],
        extra: crease.bytes - off.bytes,
      },
    );
    world.setField(eye, Ink3D, "opacity", 0);
    const disabled = await draw("disabled");
    check(
      "zero ink strength releases the depth-normal targets",
      disabled.bytes === off.bytes && disabled.pixels.every((v, i) => v === off.pixels[i]),
      { off: off.bytes, disabled: disabled.bytes },
    );

    world.set(eye, Transform3D, { y: 1 });
    world.set(eye, Camera3D, { projection: "perspective", clearColor: 0xdddddd });
    world.set(left, Transform3D, {
      x: 0,
      qy: 0,
      qx: -Math.SQRT1_2,
      qw: Math.SQRT1_2,
      scaleX: 250,
      scaleY: 250,
    });
    world.set(right, Transform3D, { x: 0, y: 0.5, z: 1, qy: 0, qw: 1, scaleX: 0.8, scaleY: 1 });
    world.set(eye, Ink3D, { opacity: 1, color: 0, depthThreshold: 0.025, grazingBoost: 8 });
    const floor = await draw("floor");
    let specks = 0,
      lines = 0;
    for (let y = 69; y < 125; y++)
      for (let x = 3; x < 189; x++) {
        if (floor.pixels[pixel(x, y)]! >= 128) continue;
        if (x < 52 || x > 140) specks++;
        else lines++;
      }
    check(
      "a continuous grazing floor stays clean around a sharp depth break",
      specks === 0 && lines >= 30,
      { specks, lines },
    );
  } finally {
    s.dispose();
  }
}

export async function spatialStylizedLayers() {
  const s = await makeApp(192, 128, { ...options, graphics3D: "presentation" });
  const world = s.app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    s.render.setQuality("high");
    const { spatial } = s.render;
    if (spatial.kind !== "rendered") throw new Error("expected a spatial renderer");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2, far: 20, clearColor: 0 });
    world.add(eye, WeatherSurface3D, { wetness: 0.5 });
    const room = world.spawn();
    addTransform3D(world, room, { z: 1, scaleX: 4, scaleY: 2 });
    world.add(room, Interior3D, { skyVisibility: 0 });
    const wall = world.spawn();
    addTransform3D(world, wall, { z: 1, scaleX: 2.5, scaleY: 1.5 });
    world.add(wall, Primitive3D, { kind: "plane" });
    world.add(wall, Surface3D, {
      kind: "toon",
      shadowTint: 0xff0000,
      specularStep: 1,
      subsurfaceMode: "separable",
      subsurfaceColor: 0xffffff,
      subsurfaceRadius: 0.05,
    });
    world.add(wall, Cutaway3D, { mode: "stencil", feather: 0 });
    const actor = world.spawn();
    addTransform3D(world, actor, { scaleX: 2 });
    world.add(actor, Primitive3D, { kind: "plane" });
    world.add(actor, Surface3D, {
      kind: "basic",
      texture: s.assets.texture("frame"),
      color: 0x00ff00,
      alphaMode: "mask",
    });
    world.add(actor, Silhouette3D, { color: 0x0000ff, opacity: 0.5 });
    spatial.setCutaway(
      { world: "presentation", entity: eye, seat: 0 },
      {
        groups: 1,
        at: { x: 0.75, y: 0, z: 0.1 },
        radiusPixels: 7,
        fadeSeconds: 0,
      },
    );
    await Effect.runPromise(s.assets.whenLoaded());
    await Effect.runPromise(s.render.prepare("startup"));
    const draw = async (name: string) => {
      const request = s.render.requestFrameDiagnostic();
      s.frame();
      const report = request.consume()!;
      request.cancel();
      const image = await s.pixels("display");
      shots["stylized-" + name] = image.png;
      const targets = report.spatial!.views[0]!.targetBytes!;
      return {
        colors: [48, 96, 144].map((x) => image.at(x, 64)),
        scattering: targets.subsurface,
        weighted: targets.wboit,
      };
    };
    const masked = await draw("masked");
    check(
      "a toon scattering receiver shares the view with a stencil aperture and cutout silhouette",
      masked.scattering > 0 &&
        close(masked.colors, [
          [188, 0, 188],
          [255, 0, 0],
          [0, 255, 0],
        ]),
      masked,
    );
    world.set(actor, Surface3D, { alphaMode: "blend", opacity: 0.5 });
    const blended = await draw("blended");
    check(
      "transparent holes in blended actors stay free of X-ray tint",
      close(blended.colors, [
        [188, 0, 188],
        [255, 0, 0],
        [0, 188, 0],
      ]),
      blended,
    );
    world.setField(actor, Surface3D, "opacity", 0);
    const invisible = await draw("invisible");
    check(
      "a fully transparent actor contributes no silhouette",
      close(invisible.colors, [
        [255, 0, 0],
        [255, 0, 0],
        [0, 0, 0],
      ]),
      invisible,
    );
    world.setField(actor, Surface3D, "opacity", 0.5);
    world.setField(eye, Camera3D, "transparency", "wboit");
    const weighted = await draw("weighted");
    const caps = gpuCaps(s.pixi.renderer()!, "web");
    const supportsWeighted = caps.halfFloatTargets && caps.drawBuffersIndexed;
    check(
      "weighted transparency preserves the visible hole and occluded tint",
      weighted.weighted > 0 === supportsWeighted && close(weighted.colors, blended.colors),
      weighted,
    );
    world.setField(wall, Primitive3D, "visible", false);
    world.remove(actor, Silhouette3D);
    world.add(actor, Cutaway3D, { mode: "stencil", feather: 0 });
    spatial.setCutaway(
      { world: "presentation", entity: eye, seat: 0 },
      {
        groups: 1,
        at: { x: 0.75, y: 0, z: -0.5 },
        radiusPixels: 7,
        fadeSeconds: 0,
      },
    );
    const cut = await draw("weighted-cut");
    check(
      "a blended stencil receiver cuts out just the selected portion in the transparency pass",
      cut.weighted > 0 === supportsWeighted &&
        close(cut.colors, [
          [0, 188, 0],
          [0, 0, 0],
          [0, 0, 0],
        ]),
      cut,
    );
  } finally {
    s.dispose();
  }
}

export async function spatialStencil(antialias = false) {
  const s = await makeApp(192, 128, { ...options, antialias });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("expected a spatial renderer");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2, far: 20, clearColor: 0 });
    const view = { world: "game" as const, entity: eye, seat: 0 };
    const plane = (x: number, z: number, scaleX: number, color: number) => {
      const entity = world.spawn();
      addTransform3D(world, entity, { x, z, scaleX, scaleY: 1.25 });
      world.add(entity, Primitive3D, { kind: "plane" });
      world.add(entity, Surface3D, { kind: "basic", color });
      return entity;
    };
    const actor = plane(0, 0, 2, 0x00ff00);
    const arm = plane(0, -0.2, 1, 0x00ff00);
    const wall = plane(-0.5, 1, 1, 0xff0000);
    const draw = async (name: string) => {
      s.frame();
      const image = await s.pixels("display");
      shots[(antialias ? "msaa-" : "") + "stencil-" + name] = image.png;
      return image;
    };
    await Effect.runPromise(render.prepare("startup"));
    const solid = await draw("solid");
    const baseline = solid.all();
    const xray = { opacity: 0.5, color: 0x0000ff };
    world.add(actor, Silhouette3D, xray);
    world.add(arm, Silhouette3D, xray);
    const hidden = await draw("hidden");
    const overlap = hidden.at(76, 64);
    check(
      "overlapping hidden limbs tint once in linear light and visible limbs keep the original color",
      close(
        [overlap, hidden.at(46, 64)],
        [
          [188, 0, 188],
          [188, 0, 188],
        ],
      ) &&
        close(
          [hidden.at(112, 64), hidden.at(146, 64)],
          [
            [0, 255, 0],
            [0, 255, 0],
          ],
        ),
      { overlap, torso: hidden.at(46, 64), visible: hidden.at(112, 64) },
    );
    world.setField(arm, Silhouette3D, "opacity", 0);
    world.remove(actor, Silhouette3D);
    const restored = await draw("removed");
    check(
      "removing both silhouette requests restores the opaque picture",
      restored.all().every((v, i) => v === baseline[i]),
      restored.at(76, 64),
    );
    world.add(wall, Cutaway3D, { mode: "stencil", fallback: "require", feather: 0 });
    const focus = { groups: 1, at: { x: -0.5, y: 0, z: 0.1 }, radiusPixels: 17, fadeSeconds: 0 };
    spatial.setCutaway(view, focus);
    world.add(actor, Silhouette3D, xray);
    const request = render.requestFrameDiagnostic();
    const opening = await draw("opening");
    const samples = request.consume()!.resources!.views[0]!.samples;
    request.cancel();
    check(
      "stencil and X-ray bits keep a sharp circle over the occluded actor",
      samples === (antialias ? 4 : 1) &&
        close(
          [opening.at(64, 64), opening.at(79, 64), opening.at(83, 64)],
          [
            [0, 255, 0],
            [0, 255, 0],
            [188, 0, 188],
          ],
        ),
      { samples, inside: opening.at(64, 64), outer: opening.at(83, 64) },
    );
    const camera = render.displayedViews.find((v) => v.kind === "3d" && v.camera === eye);
    if (!camera || camera.kind !== "3d") throw new Error("expected a displayed spatial camera");
    const hit = await spatial.pick(camera, 64, 64);
    const blocked = await spatial.pick(camera, 86, 64);
    check(
      "displayed picks pass through the aperture and stop at the wall outside it",
      hit.kind === "hit" &&
        hit.entity === actor &&
        blocked.kind === "hit" &&
        blocked.entity === wall,
      {
        hit: hit.kind === "hit" ? hit.entity : hit.kind,
        blocked: blocked.kind === "hit" ? blocked.entity : blocked.kind,
      },
    );
    world.setField(wall, Transform3D, "z", -0.5);
    const behind = await draw("behind");
    check(
      "moving the wall behind the actor clears the silhouette",
      close([behind.at(46, 64)], [[0, 255, 0]]),
      behind.at(46, 64),
    );
    spatial.setCutaway(view);
    world.setField(wall, Transform3D, "z", 1);
    const closed = await draw("closed");
    check(
      "a cleared focus closes the hole without clearing the X-ray request",
      close([closed.at(64, 64)], [[188, 0, 188]]),
      closed.at(64, 64),
    );
    world.remove(actor, Silhouette3D);
    render.setQuality("high");
    world.setField(eye, Camera3D, "transparency", "wboit");
    world.setField(wall, Primitive3D, "visible", false);
    const veil = plane(0, 2, 2, 0x0000ff);
    world.set(veil, Surface3D, { alphaMode: "blend", opacity: 0.5 });
    world.add(veil, Cutaway3D, { mode: "stencil", fallback: "require", feather: 0 });
    const caps = gpuCaps(s.pixi.renderer()!, "web");
    const weighted = caps.halfFloatTargets && caps.drawBuffersIndexed;
    const sampleVeil = async (label: string, expected: number[][]) => {
      const ticket = render.requestFrameDiagnostic();
      const image = await draw(label);
      const report = ticket.consume()!;
      ticket.cancel();
      const actual = [64, 88, 128].map((x) => image.at(x, 64));
      const count = report.resources!.views[0]!.samples;
      const bytes = report.spatial!.views[0]!.targetBytes!.wboit;
      check(
        label + " at " + (antialias ? "4x" : "1x"),
        count === (antialias ? 4 : 1) && bytes > 0 === weighted && close(actual, expected),
        { count, bytes, actual, expected },
      );
    };
    const open = [0, 255, 0];
    const covered = [0, 188, 188];
    spatial.setCutaway(view, focus);
    await sampleVeil("weighted aperture opens", [open, covered, covered]);
    spatial.setCutaway(view, { ...focus, at: { ...focus.at, x: 0.5 } });
    await sampleVeil("moving the weighted aperture restores the previous location", [
      covered,
      covered,
      open,
    ]);
    spatial.setCutaway(view);
    await sampleVeil("releasing the weighted aperture restores both locations", [
      covered,
      covered,
      covered,
    ]);
    world.setField(wall, Primitive3D, "visible", true);
    spatial.setCutaway(view, focus);
    await sampleVeil("opaque and weighted surfaces share a stencil opening", [
      open,
      [188, 0, 188],
      covered,
    ]);
    world.destroyImmediate(veil);
    world.setField(eye, Camera3D, "transparency", "sorted");
    world.set(wall, Transform3D, {
      x: 0,
      scaleX: 2,
      qy: Math.sin(Math.PI / 8),
      qw: Math.cos(Math.PI / 8),
    });
    spatial.setCutaway(view, { ...focus, at: { x: 0, y: 0, z: 1 }, radiusPixels: 30 });
    const split = await draw("straddling");
    const sides = [split.at(58, 64), split.at(80, 64), split.at(112, 64)];
    check(
      "a wall crossing the focus retains its rear half inside the stencil aperture",
      close(sides, [
        [255, 0, 0],
        [0, 255, 0],
        [255, 0, 0],
      ]),
      sides,
    );

    world.setField(wall, Primitive3D, "visible", false);
    world.setField(actor, Transform3D, "scaleX", 3);
    const foci = Array.from({ length: 17 }, (_, i) => {
      const x = ((i - 8) * 10) / 64,
        y = (i % 2 ? 12 : -12) / 64;
      const strip = plane(x, 1, 10 / 64, 0xff0000);
      const groups = 1 << i;
      world.add(strip, Cutaway3D, { mode: "stencil", group: groups, feather: 0 });
      return { ...focus, groups, at: { x, y, z: 0.25 }, radiusPixels: 9 };
    });
    spatial.setCutaway(view, ...foci);
    const independent = await draw("groups");
    const order = independent.all();
    const columns = foci.map(({ at }) => [
      independent.at(96 + 64 * at.x, 64 - 64 * at.y),
      independent.at(96 + 64 * at.x, 64 + 64 * at.y),
    ]);
    check(
      "seventeen foci retain their own masks after the four stencil bits wrap",
      columns.every((column) =>
        close(column, [
          [0, 255, 0],
          [255, 0, 0],
        ]),
      ),
      columns,
    );
    spatial.setCutaway(view, ...foci.reverse());
    const reverse = await draw("reverse");
    check(
      "reordering foci preserves every pixel",
      reverse.all().every((v, i) => v === order[i]),
      columns,
    );
  } finally {
    s.dispose();
  }
}
