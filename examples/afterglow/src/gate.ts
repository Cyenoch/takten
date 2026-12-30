import {
  vfxMaterialValues,
  type VfxSubject,
  type VfxShader,
  type VfxValues,
} from "@takten/animation/vfx";
import { Assets } from "@takten/assets";
import { Camera2D, Camera3D, cameraPlugin } from "@takten/camera";
import { FRAME_ORDER, type Plugin } from "@takten/core";
import { defineRuntimeResource, type EntityId } from "@takten/ecs";
import { graphics3D, Light3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import {
  AmbientLight2D,
  LightOccluder2D,
  PointLight2D,
  presentationLight2dPlugin,
  SpriteNormal,
} from "@takten/light2d";
import { mat2d } from "@takten/math";
import {
  defineLayers,
  Material,
  project3D,
  Render,
  RenderTarget2D,
  shaderHandle,
  setUniforms,
  spriteSurface,
  targetTexture,
  type View2D,
  type View3D,
} from "@takten/render";
import { Sprite } from "@takten/sprite";
import { addTransform, addTransform3D, Transform2D, Transform3D } from "@takten/transform";

export const layers = defineLayers("east", "west", "sails", "impact", "gate", {
  name: "hud",
  space: "screen",
});
const sails = layers.index("sails");
const impact = layers.index("impact");
const beam = layers.index("gate");
const unitsPerMetre = 100;
const ProjectGate = defineRuntimeResource<"ProjectGate", (camera: View2D) => View2D>("ProjectGate");

// Both upright orthographic eyes face the skiff plane at z=0. Planar Y points down.
function skiffPlane(eye: View3D) {
  const origin = project3D(eye, { x: 0, y: 0, z: 0 });
  const right = project3D(eye, { x: 1, y: 0, z: 0 });
  const down = project3D(eye, { x: 0, y: -1, z: 0 });
  if (origin.kind !== "visible" || right.kind !== "visible" || down.kind !== "visible")
    throw new Error("Afterglow: skiff plane outside camera " + eye.camera);
  return {
    a: (right.x - origin.x) / unitsPerMetre,
    b: 0,
    c: 0,
    d: (down.y - origin.y) / unitsPerMetre,
    tx: origin.x - eye.viewport.width / 2,
    ty: origin.y - eye.viewport.height / 2,
  };
}

export const plugins: Plugin[] = [
  cameraPlugin,
  graphics3D({ storage: "presentation" }),
  presentationLight2dPlugin,
  {
    name: "afterglow.projection",
    build(builder) {
      builder.presentationFrame(
        "afterglow.project",
        (app) => {
          const render = app.get(Render);
          const world = app.presentation;
          return () => {
            if (!world.hasResource(ProjectGate) || !render.size.width || !render.size.height)
              return;
            const project = world.getResource(ProjectGate);
            render.setViews(
              render.views.map((view) => (view.kind === "2d" ? project(view) : view)),
              render.targetViews,
            );
          };
        },
        FRAME_ORDER.views + 0.5,
      );
    },
  },
];
export const file = "gate.vfx.json";

export function options({ load = 1, second = true }: VfxValues) {
  return {
    layer: impact,
    overrides: {
      "first-sparks": { countScale: Number(load) },
      "second-sparks": { countScale: second ? Number(load) : 0 },
      "second-ribbon": { countScale: second ? 1 : 0 },
    },
  };
}

export const gate: VfxSubject = {
  stage: { layers, plugins, options },
  contributions: ["outline", "hit", "dissolve", "distortion", "light"],
  mount(app) {
    const world = app.presentation;
    const assets = app.get(Assets);
    const render = app.get(Render);
    const texture = (path: string) => assets.byPath("texture", path);
    function image(map: number, layer: number, zIndex = 0) {
      const id = world.spawn();
      addTransform(world, id);
      world.add(id, Sprite, { texture: map, layer, zIndex });
      return id;
    }
    function shape(
      x: number,
      y: number,
      z: number,
      w: number,
      h: number,
      d: number,
      color: number,
      kind: "box" | "sphere" = "box",
    ) {
      const id = world.spawn();
      addTransform3D(world, id, { x, y, z, scaleX: w, scaleY: h, scaleZ: d });
      world.add(id, Primitive3D, { kind });
      world.add(id, Surface3D, { color, roughness: 0.44 });
      return id;
    }
    const ambient = world.spawn();
    addTransform3D(world, ambient);
    world.add(ambient, Light3D, { kind: "ambient", intensity: 1.6, color: 0xb7dbff });
    const sun = world.spawn();
    addTransform3D(world, sun, { x: -3, y: 3, z: 4 });
    world.add(sun, Light3D, { kind: "point", color: 0xffac66, intensity: 74 });
    const views = [0, 1].map((side) => {
      const sign = side === 0 ? 1 : -1;
      const target = targetTexture(assets, side === 0 ? "east" : "west");
      const eye = world.spawn();
      addTransform3D(world, eye, { z: sign * 8, qy: side, qw: 1 - side });
      world.add(eye, Camera3D, {
        projection: "orthographic",
        height: 6.4,
        order: -2 + side,
        clearColor: 0x102841,
      });
      world.add(eye, RenderTarget2D, { texture: target, width: 1152, height: 640 });
      const sky = shape(0, 0, -sign * 9, 11.52, 6.4, 0.05, 0xffffff);
      world.set(sky, Surface3D, { kind: "basic", texture: texture("horizon.png") });
      const camera = world.spawn();
      addTransform(world, camera);
      world.add(camera, Camera2D, {
        viewHeight: 640,
        order: side,
        layerMask: (1 << side) | (1 << sails) | (1 << impact) | (1 << beam),
        clearColor: 0x07172b,
      });
      const backdrop = image(target, side);
      const lenses = [1, 2].map((order) => {
        const lens = image(target, side, order);
        world.add(lens, Material, {});
        return lens;
      });
      // Each eye sees its own near pier, the opposite pier behind the moving skiff.
      const pier = shape(sign * 1.78, -1.2, sign * 2.2, 0.45, 4.8, 0.6, 0x2a586c);
      world.set(pier, Transform3D, { qz: sign * 0.1, qw: Math.sqrt(0.99) });
      for (let i = 0; i < 5; i++) {
        const lamp = shape(
          sign * (1.47 + i * 0.1),
          0.56 - i * 0.5,
          sign * 2.55,
          0.2,
          0.07,
          0.05,
          0xff9658,
        );
        world.set(lamp, Surface3D, { kind: "basic" });
      }
      return { camera, eye, target, backdrop, lenses };
    });
    for (let i = -7; i <= 7; i++) {
      const h = 0.65 + 0.42 * Math.sin(i * 31.5);
      shape(i * 0.72, h * 0.5 - 2.9, 0, 0.68, h, 2.4, 0x18465b);
      const led = shape(i * 0.72, h - 2.95, 0, 0.52, 0.04, 2.42, 0x3ce4c5);
      world.set(led, Surface3D, { kind: "basic" });
    }
    const core = shape(0, 0, 0, 1.66, 1.66, 1.66, 0x176886, "sphere");
    const fins = [-1, 1].map((sign) =>
      shape(0, 0, 0, 1.52, 0.23, 0.68, sign === 1 ? 0xff8534 : 0x54deb8),
    );
    const parts = [0, 1].map((i) => {
      const skin = (atlas: string) =>
        spriteSurface(
          i === 0 ? "cloth" : "metal",
          {
            color: atlas + "#xywh=" + 192 * i + ",0,192,192",
            normal: {
              atlas: "relief.png",
              strength: i === 0 ? 0.3 : 1,
              specular: i === 0 ? 0.05 : 0.9,
            },
            ...(i === 0 && { emissionMask: "flux.png" }),
          },
          texture,
        );
      const copper = skin("sail.png");
      const jade = skin("jade.png");
      const id = image(copper.sprite.texture, sails, i);
      world.add(id, SpriteNormal, copper.normal!);
      world.add(id, Material, { map: copper.map });
      return { id, copper, jade };
    });
    const post = image(texture("gate.png"), beam);
    world.add(post, LightOccluder2D, {
      pointCount: 4,
      points: [-18, -320, 18, -320, 18, 320, -18, 320],
      mask: 1,
    });
    const fill = world.spawn();
    world.add(fill, AmbientLight2D, { energy: 0.6, layerMask: 1 << sails });
    const lights = [-1, 1].map((sign) => {
      const id = world.spawn();
      addTransform(world, id, { x: 46 * sign });
      world.add(id, PointLight2D, {
        range: 280,
        height: 70,
        color: sign === 1 ? 0xffba6a : 0x8bffff,
        layerMask: 1 << sails,
        castShadows: true,
      });
      return id;
    });
    world.flush();
    const handles = new WeakMap<VfxShader, number>();
    return (sample, muted, shaders) => {
      const { age, quality, parameters: p } = sample;
      // A held inspection can jump directly to a later pass before another loading turn.
      for (const shader of shaders.values()) {
        if (!shader.spatial && !handles.has(shader))
          handles.set(shader, shaderHandle(assets, shader));
      }
      function bind(entity: EntityId, name: string, parameters: VfxValues = p) {
        const shader = shaders.get(name);
        if (!shader || shader.spatial) throw new Error(file + ": missing planar material " + name);
        world.setField(entity, Material, "shader", handles.get(shader)!);
        setUniforms(
          world,
          entity,
          Material,
          shader,
          vfxMaterialValues(shader, { ...sample, parameters }).uniforms,
        );
      }
      const x = 46 * Math.sin(((age - 0.35) * Math.PI) / 0.3);
      world.setField(core, Transform3D, "x", x / unitsPerMetre);
      fins.forEach((fin, i) => {
        const sign = i === 0 ? -1 : 1;
        const half = sign * 0.29 + age * 2;
        world.set(fin, Transform3D, {
          x: x / unitsPerMetre + sign * 0.84,
          y: sign * 0.2,
          qz: Math.sin(half),
          qw: Math.cos(half),
        });
      });
      const enabled = (id: string) => !muted.has(id);
      const hits = lights.map((id, i) => {
        const hit = sample.costs.find((c) => c.id === (i === 0 ? "first-sparks" : "second-sparks"));
        const elapsed = hit?.activeSeconds;
        const power = elapsed === undefined ? 0 : Math.max(0, 1 - elapsed / 0.61);
        const [x, y] = hit?.origin ?? [0, 0];
        world.set(id, Transform2D, { x: x + Number(p.lightX), y: y - 68 });
        world.set(id, PointLight2D, {
          enabled: enabled("light") && power > 0,
          energy: 2.4 * power,
          shadowMask: Number(p.lightMask),
        });
        return { power, x, y };
      });
      const flash = Math.max(...hits.map((h) => h.power));
      const split = !!p.split;
      const lens = enabled("distortion") && quality === "high" && flash > 0;
      views.forEach(({ camera, eye, lenses }, i) => {
        const active = split || i === 0;
        world.set(eye, Camera3D, { active });
        world.set(camera, Camera2D, { active, viewportX: i * 0.5, viewportWidth: split ? 0.5 : 1 });
        lenses.forEach((id, hit) => {
          world.setField(id, Sprite, "visible", active && lens && hits[hit]!.power > 0);
        });
      });
      world.setResource(ProjectGate, (camera) => {
        if (camera.cameraWorld !== world) return camera;
        const pair = views.find((v) => v.camera === camera.camera);
        if (!pair) return camera;
        const eye = render.targetViewForFrame(pair.target);
        if (eye?.kind !== "3d") throw new Error("Afterglow: missing spatial camera " + pair.eye);
        const plane = skiffPlane(eye);
        // The target texture already contains the eye projection. Cancel it on textured quads only.
        const inverse = mat2d.invert(mat2d.identity(), plane);
        const quad = { x: inverse.tx, y: inverse.ty, scaleX: inverse.a, scaleY: inverse.d };
        world.set(pair.backdrop, Transform2D, quad);
        pair.lenses.forEach((id, hit) => {
          if (!world.getField(id, Sprite, "visible")) return;
          const { x, y, power } = hits[hit]!;
          world.set(id, Transform2D, quad);
          const center = p.center as readonly number[];
          const offset = mat2d.transformPoint({ x: 0, y: 0 }, plane, x, y);
          bind(id, "distortion", {
            ...p,
            center: [
              center[0]! + offset.x / eye.viewport.width,
              center[1]! + offset.y / eye.viewport.height,
            ],
            amount: Number(p.amount) * power,
          });
        });
        return { ...camera, matrix: mat2d.multiply(mat2d.identity(), camera.matrix, plane) };
      });
      world.setField(post, Transform2D, "x", Number(p.gateX));
      parts.forEach(({ id, copper, jade }, i) => {
        world.set(id, Transform2D, {
          x,
          rotation: i === 0 ? 0 : age * 1.3,
          scaleX: 1.55,
          scaleY: 1.55,
        });
        const skin = p.mirror ? jade : copper;
        world.set(id, Sprite, { ...skin.sprite, flipX: !!p.mirror });
        world.setField(id, Material, "shader", 0);
      });
      const dissolve = quality !== "low" && enabled("dissolve");
      const outline = enabled("outline");
      const hit = enabled("hit") && flash > 0;
      if (dissolve) bind(parts[0]!.id, "dissolve");
      if (hit)
        bind(parts[1]!.id, outline ? "strike" : "hit", { ...p, gain: Number(p.gain) * flash });
      else if (outline) bind(parts[1]!.id, "outline");
      return {
        light: (enabled("light") && flash > 0) || "no active light",
        dissolve: dissolve || "low: solid cloth, no mask sample",
        distortion:
          lens || (quality === "high" ? "no active lens" : quality + ": omit scene displacement"),
        hit: hit || "no active hit",
        outline: outline || "outline muted",
      };
    };
  },
};
