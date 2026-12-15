import type { App } from "@takten/core";
import {
  ParticleEmitter,
  Particles,
  SimParticles,
  type ParticleEffectDef,
} from "@takten/particles";
import { Effect, Layer } from "effect";

import { definePlugin, EditCamera, EditorServiceKey, Store, t } from "../../client/api";
import { EffectView } from "./effectView";
import {
  CURVE_SUFFIX,
  EFFECT_SUFFIX,
  effectsUsingCurveOrGradient,
  GRADIENT_SUFFIX,
  withCurves,
} from "./model";
import { valueName } from "./names";
import type { PreviewSettings } from "./preview";
import { emitterBounds, playSelected } from "./room";
import { PARTICLE_TEMPLATES } from "./templates";

const ICON = "particles" as const;

/** Editing particle effects while they play. */
export const particlesPlugin = definePlugin({
  name: "editor-particles",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const owner = "editor-particles";
        const camera = new EditCamera(sessionStorage, "takten-editor.particles");
        yield* Effect.acquireRelease(
          Effect.sync(() => camera.persist()),
          (stop) => Effect.sync(stop),
        );
        const settings = new Store<PreviewSettings>({
          playing: true,
          speed: 1,
          background: "dark",
          guides: true,
        });
        const replaceInApp = (app: App, path: string, def: ParticleEffectDef) => {
          const { data } = editor.connection.state;
          // The project can have effects without the plugin that plays them.
          app
            .tryGet(Particles)
            ?.replaceEffect(
              path,
              withCurves(data, (name) => editor.assetFileOf(name), def),
            )
            .catch((error: unknown) => editor.report(error));
        };
        for (const component of ["ParticleEmitter", "SimParticles"]) {
          yield* editor.entityIcon({ component, icon: ICON, always: true }, owner);
        }
        yield* editor.entityBounds(emitterBounds, owner);
        yield* editor.viewportHandles(
          {
            component: "ParticleEmitter",
            animated: true,
            create: playSelected,
          },
          owner,
        );
        yield* editor.dataFiles(
          {
            suffix: EFFECT_SUFFIX,
            valueName,
            apply(app, path, content) {
              replaceInApp(app, path, content as unknown as ParticleEffectDef);
            },
            remove(app, path) {
              const particles = app.tryGet(Particles);
              if (!particles) return;
              const handle = particles.effects.file(path);
              const { world } = app;
              if (app.components.has(ParticleEmitter.name)) {
                const query = world.query(ParticleEmitter);
                for (let i = 0; i < query.count(); i++) {
                  const entity = query.seek(i);
                  if (world.getField(entity, ParticleEmitter, "effect") === handle) {
                    particles.clear(entity);
                  }
                }
              }
              if (app.components.has(SimParticles.name)) {
                const query = world.query(SimParticles);
                for (let i = 0; i < query.count(); i++) {
                  const entity = query.seek(i);
                  if (world.getField(entity, SimParticles, "effect") === handle) {
                    particles.clear(entity);
                  }
                }
              }
              // Replace with a silent zero-rate effect so deleted particle assets never keep emitting stale particles.
              particles
                .replaceEffect(path, {
                  rate: 0,
                  lifetime: 0.01,
                  max: 1,
                } as unknown as ParticleEffectDef)
                .catch((error: unknown) => editor.report(error));
            },
          },
          owner,
        );
        for (const suffix of [CURVE_SUFFIX, GRADIENT_SUFFIX]) {
          const refreshAffected = (app: App, path: string) => {
            const { data } = editor.connection.state;
            for (const effect of effectsUsingCurveOrGradient(
              data,
              (file) => editor.assetPathOf(file),
              path,
            )) {
              replaceInApp(app, effect.path, effect.def);
            }
          };
          yield* editor.dataFiles(
            {
              suffix,
              apply: refreshAffected,
              remove: refreshAffected,
            },
            owner,
          );
        }
        yield* editor.fileKind(
          {
            files: EFFECT_SUFFIX,
            asset: "particle",
            title: t.particles.title,
            icon: ICON,
            view: ({ file }) => <EffectView file={file} camera={camera} settings={settings} />,
            create: {
              path: editor.assetFileOf("particles/effect"),
              templates: PARTICLE_TEMPLATES,
            },
            place: (effect) => [
              { preset: "particles/emitter", components: { ParticleEmitter: { effect } } },
            ],
          },
          owner,
        );
      }),
    ),
});
