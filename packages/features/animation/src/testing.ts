import { defineComponent, defineEvent, f64, NULL_ENTITY, type EntityId } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { audioPlugin, type AudioBackend } from "@takten/audio";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { particlesPlugin, type ParticleEffectDef } from "@takten/particles";
import { registerRenderComponents } from "@takten/render";
import { authoring as renderAuthoring } from "@takten/render/authoring";
import { ComponentRegistry } from "@takten/scene";
import { Sprite, spritePlugin } from "@takten/sprite";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { ChildOf, Transform2D, addTransform, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { Effect } from "effect";

import { authoring } from "./authoring";

import {
  clipBuilder,
  compileAnimations,
  compileClip,
  compileMachine,
  type MachineDoc,
} from "./documents";
import {
  AnimationFinished,
  AnimationPart,
  Animations,
  animationPlugin,
  partId,
  type ClipData,
  type MachineData,
  type ParameterDocs,
} from "./index";

/** Test fixture shared by the test files of this package. */

export const Hit = defineEvent("Hit", () => ({ entity: NULL_ENTITY, damage: 0, on: false }));
export const Glow = defineComponent("Glow", { amount: f64(0) });

export const registry = new ComponentRegistry({ names: { layer: ["world"] } })
  .use(transformAuthoring, renderAuthoring, spriteAuthoring, authoring)
  .register(Glow);

export const schema = { registry, events: [Hit] };

/** A clip document written in TypeScript. */
export const clipDoc = clipBuilder({ components: [Transform2D, Sprite, Glow], events: [Hit] });

/** A clip written in TypeScript, compiled. */
export const clip = (doc: Parameters<typeof clipDoc>[0]): ClipData =>
  compileClip(clipDoc(doc), "test.clip.json", schema);

/** A machine compiled with the machines it contains, by name. */
export const machine = <P extends ParameterDocs>(
  doc: MachineDoc<P>,
  inner: Readonly<Record<string, MachineDoc>> = {},
): MachineData<P> => compileMachine(doc, "test.machine.json", (name) => inner[name]);

export const FRAMES = ["f0.png", "f1.png", "f2.png", "f3.png"];

export function setup(
  files: Readonly<Record<string, string>> = {},
  /** What the game does in `update`, after the animation plugin. */
  game: () => void = () => {},
  /** Particle effects by path. Without them the game has no `particlesPlugin`. */
  effects?: Readonly<Record<string, ParticleEffectDef>>,
  /** Without one the game has no `audioPlugin`. */
  audio?: AudioBackend<any, any>,
) {
  const builder = createApp({ stepRate: 60, rollback: true, deterministic: true, maxEntities: 256 })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use({ name: "glow", build: (b) => void b.component(Glow) })
    .use({ name: "render", build: registerRenderComponents })
    .use(
      animationPlugin({
        events: [Hit],
        names: registry.nameLists,
        // Compiles the source files as the build does.
        readText: (path) =>
          Effect.tryPromise({
            try: async () => {
              if (files[path] === undefined) throw new Error("404");
              const read = async (at: string) => files[at] as string;
              const data = await compileAnimations(schema, read, Object.keys(files));
              return JSON.stringify(data[path]);
            },
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          }),
      }),
    )
    .use({ name: "game", build: (b) => void b.system("update", "game", () => game) });
  if (effects) {
    const fetchText = (path: string) =>
      path in effects
        ? Effect.succeed(JSON.stringify(effects[path]))
        : Effect.fail(new Error("404"));
    builder.use(particlesPlugin({ platform: { fetchText } }));
  }
  if (audio) builder.use(audioPlugin({ backend: audio }));
  const app = buildTestApp(builder);
  const { world } = app;
  const anim = app.get(Animations);
  const assets = app.get(Assets);
  assets.setLoader("texture", { load: () => Effect.succeed(null), unload() {} });
  assets.defineSequence("walk", FRAMES);
  const entity = (parent?: EntityId, part?: string): EntityId => {
    const e = world.spawn();
    addTransform(world, e);
    if (parent !== undefined) world.relate(e, ChildOf, parent);
    if (part !== undefined) world.add(e, AnimationPart, { id: partId(part) });
    return e;
  };
  const x = (e: EntityId) => world.getField(e, Transform2D, "x");
  return { app, world, anim, assets, entity, x };
}

/** Everything the events of the next `steps` steps say, with the step that sent them counted from 1. */
export function record(app: App, steps: number): string[] {
  const out: string[] = [];
  let step = 0;
  const offs = [
    app.onStepEvent(Hit, (ev) => out.push(`${step}:hit ${ev.damage}`)),
    app.onStepEvent(AnimationFinished, (ev) => out.push(`${step}:end ${ev.state}`)),
  ];
  for (step = 1; step <= steps; step++) app.step();
  for (const off of offs) off();
  return out;
}

/** Hash and events of each of the next `steps` steps. */
export function trace(app: App, steps: number): string[] {
  return Array.from({ length: steps }, () => {
    const events = record(app, 1);
    return `${app.world.stateHash()} ${events.join()}`;
  });
}
