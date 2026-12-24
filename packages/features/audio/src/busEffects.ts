/** Effects of a bus, heard in the order given. Wet sound is added to the untouched one. */
export type BusEffect =
  | {
      readonly type: "lowpass" | "highpass";
      /** Hz. */
      readonly frequency: number;
      /** Boost at `frequency` in dB, default -3 (flat). */
      readonly resonance?: number;
    }
  | {
      readonly type: "delay";
      /** Between echoes, up to 2. */
      readonly seconds: number;
      /** How loud each echo is next to the one before, below 1. Default 0.4. */
      readonly feedback?: number;
      /** Linear gain of the first echo, default 0.4. */
      readonly wet?: number;
    }
  | {
      readonly type: "reverb";
      /** Until the sound has fallen by 60 dB. */
      readonly seconds: number;
      /** Hz; above it the sound dies away faster, like in a room with soft walls. Default 5000. */
      readonly damping?: number;
      /** Linear gain; at 1 the reverb of a sound carries about as much energy as the sound. Default 0.3. */
      readonly wet?: number;
    }
  | {
      readonly type: "compressor";
      /** dB, default -24. */
      readonly threshold?: number;
      /** Default 4. */
      readonly ratio?: number;
      /** Seconds, default 0.003. */
      readonly attack?: number;
      /** Seconds, default 0.25. */
      readonly release?: number;
    };

/**
 * What a host may lack. `musicEffects`: bus effects also apply to music. `musicLayers`: the layers of a music section
 * play in step.
 */
export type AudioFeature =
  | BusEffect["type"]
  | "pan"
  | "pitch"
  | "musicEffects"
  | "musicLayers"
  | "voiceFilter"
  | "voiceSend"
  | "hrtf"
  | "voiceDelay";

/** Throws for values that would be silent, deafening or rejected by the host without saying which effect it was. */
export function checkEffect(effect: BusEffect): void {
  const check = (name: string, value: number | undefined, min: number, max: number) => {
    if (value === undefined || (value >= min && value <= max)) return;
    throw new Error(
      `[audio] ${effect.type}: ${name} must be between ${min} and ${max}, got ${value}`,
    );
  };
  switch (effect.type) {
    case "lowpass":
    case "highpass":
      check("frequency", effect.frequency, 10, 24000);
      check("resonance", effect.resonance, -40, 40);
      break;
    case "delay":
      check("seconds", effect.seconds, 0.01, 2);
      check("feedback", effect.feedback, 0, 0.95);
      check("wet", effect.wet, 0, 1);
      break;
    case "reverb":
      check("seconds", effect.seconds, 0.1, 20);
      check("damping", effect.damping, 100, 24000);
      check("wet", effect.wet, 0, 1);
      break;
    case "compressor":
      check("threshold", effect.threshold, -100, 0);
      check("ratio", effect.ratio, 1, 20);
      check("attack", effect.attack, 0, 1);
      check("release", effect.release, 0, 1);
  }
}
