import { Assets } from "@takten/assets";
import { CurrentApp, type AppBuilder, type Capabilities } from "@takten/core";
import { Context, Effect, Layer, type Scope } from "effect";

import type { BusLayout } from "./buses";
import type { AudioDevice, AudioDeviceHost, SoundLevels, VoiceId } from "./device";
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
) {
  return b.provide(AudioMixer, {
    backend: backend.name,
    capabilities: backend.capabilities,
    layer: Layer.effect(
      AudioMixer,
      Effect.gen(function* () {
        const assets = yield* Assets;
        let voiceEnded: (voice: VoiceId) => void = () => {};
        const device = yield* backend.create({
          busParents: layout.parents,
          levels,
          voiceEnded: (voice) => voiceEnded(voice),
        });
        const mixer = new Mixer(
          device,
          (cb) => {
            voiceEnded = cb;
          },
          assets,
          layout,
          new SoundTable(assets, sounds, groups),
          levels,
          maxVoices,
          (yield* CurrentApp).isEditorPreview,
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => mixer.dispose()));
        return mixer;
      }),
    ),
  });
}
