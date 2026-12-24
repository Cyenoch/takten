import type { VoiceParams } from "@takten/audio";
import type { EffectsContext } from "./context";
import { Ramp } from "./ramp";

export interface Panner {
  readonly output: AudioNode;
  moveTo(pan: number, at: number, seconds: number, relative?: VoiceParams["relative"]): void;
}

export const canPan = (ctx: EffectsContext): boolean =>
  !!ctx.createStereoPanner || (!!ctx.createChannelMerger && !!ctx.createChannelSplitter);

/** Places `input` between the speakers; undefined if the host cannot. */
export function createPanner(
  ctx: EffectsContext,
  input: AudioNode,
  channels: number,
  pan: number,
  relative?: VoiceParams["relative"],
): Panner | undefined {
  if (relative && ctx.createPanner) {
    const output = ctx.createPanner();
    output.panningModel = "HRTF";
    output.rolloffFactor = 0;
    const x = new Ramp(output.positionX, relative.x);
    const y = new Ramp(output.positionY, relative.y);
    const z = new Ramp(output.positionZ, relative.z);
    input.connect(output);
    return {
      output,
      moveTo(_, at, seconds, position) {
        x.moveTo(position?.x ?? 0, at, seconds);
        y.moveTo(position?.y ?? 0, at, seconds);
        z.moveTo(position?.z ?? 0, at, seconds);
      },
    };
  }
  const node = ctx.createStereoPanner?.();
  if (node) {
    const ramp = new Ramp(node.pan, pan);
    input.connect(node);
    return { output: node, moveTo: (to, at, seconds) => ramp.moveTo(to, at, seconds) };
  }
  // WeChat has no stereo panner: one gain per speaker does the same.
  const merger = ctx.createChannelMerger?.(2);
  const splitter = ctx.createChannelSplitter?.(2);
  if (!merger || !splitter) return undefined;
  const gainsOf = channels === 1 ? placeMono : balanceStereo;
  if (channels > 1) input.connect(splitter);
  const sides = gainsOf(pan).map((gain, side) => {
    const speaker = ctx.createGain();
    if (channels === 1) input.connect(speaker);
    else splitter.connect(speaker, side);
    speaker.connect(merger, 0, side);
    return new Ramp(speaker.gain, gain);
  });
  return {
    output: merger,
    moveTo(to, at, seconds) {
      const gains = gainsOf(to);
      sides.forEach((ramp, side) => ramp.moveTo(gains[side] as number, at, seconds));
    },
  };
}

/** Equally loud everywhere, like the stereo panner for mono sounds. */
function placeMono(pan: number): [number, number] {
  const angle = ((pan + 1) * Math.PI) / 4;
  return [Math.cos(angle), Math.sin(angle)];
}

/** Keeps the stereo image and turns down the far side. The stereo panner would also move that side over. */
function balanceStereo(pan: number): [number, number] {
  return [Math.cos((Math.max(0, pan) * Math.PI) / 2), Math.cos((Math.max(0, -pan) * Math.PI) / 2)];
}
