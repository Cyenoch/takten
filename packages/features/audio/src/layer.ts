import { Assets, PreparationFailure } from "@takten/assets";
import { CurrentApp, type AppBuilder, type Capabilities } from "@takten/core";
import { Context, Effect, Layer, type Scope } from "effect";

import type { ObstructionOptions } from "./obstruction";
import type { spatialAudio3D } from "./spatial3d";
import type { BusLayout } from "./buses";
import type { AudioDevice, AudioDeviceHost, SoundLevels } from "./device";
import type { SoundLimit } from "./limits";
import { Mixer, type AudioMixerApi } from "./mixer";
import { SoundTable, type SoundConfig } from "./sounds";

export class AudioMixer extends Context.Service<AudioMixer, AudioMixerApi>()(
  "@takten/audio/AudioMixer",
) {}

export interface AudioBackend<out E = never, out R = never> {
  readonly name: string;
  readonly capabilities: Capabilities;
  create(host: AudioDeviceHost): Effect.Effect<AudioDevice, E, Scope.Scope | R>;
}

export function provideAudio<BA extends AppBuilder<any, any>, E, R>(
  b: BA,
  backend: AudioBackend<E, R>,
  layout: BusLayout,
  sounds: Readonly<Record<string, SoundConfig>>,
  groups: Readonly<Record<string, SoundLimit>>,
  levels: SoundLevels,
  maxVoices: number,
  spatial?: typeof spatialAudio3D,
  obstruction?: ObstructionOptions,
) {
  return b.provide(AudioMixer, {
    backend: backend.name,
    capabilities: backend.capabilities,
    layer: Layer.effect(
      AudioMixer,
      Effect.gen(function* () {
        const assets = yield* Assets;
        let mixer: Mixer;
        const device = yield* backend.create({
          outputChanged: () => mixer.outputChanged(),
          loopPosition: (voice, duration) => mixer.loopPosition(voice, duration),
          busParents: layout.parents,
          levels,
          voiceEnded: (voice) => mixer.voiceEnded(voice),
        });
        mixer = new Mixer(
          device,
          assets,
          layout,
          new SoundTable(assets, sounds, groups, layout.names.length),
          (handles) =>
            device.prepareSounds?.(handles) ??
            Effect.fail(
              new PreparationFailure({
                subject: "sound pool",
                reason: "capability",
                detail: device.output.path + " cannot certify decoded residency",
              }),
            ),
          levels,
          maxVoices,
          yield* CurrentApp,
          spatial,
          obstruction,
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => mixer.dispose()));
        return mixer;
      }),
    ),
  });
}
