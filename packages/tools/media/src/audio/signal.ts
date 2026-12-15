import decodeFlac from "@audio/decode-flac";
import decodeMp3 from "@audio/decode-mp3";
import decodeVorbis from "@audio/decode-vorbis";
import decodeWav from "@audio/decode-wav";
import encodeMp3 from "@audio/encode-mp3";
import lufs from "@audio/loudness-lufs";
import truePeak from "@audio/loudness-truepeak";

import { isCutOff } from "./complete";

export interface Signal {
  readonly rate: number;
  /** One or two channels of the same length. */
  readonly channels: readonly Float32Array[];
}

interface Decoded {
  readonly channelData: readonly Float32Array[];
  readonly sampleRate: number;
}

/** By extension. There is no free decoder of AAC, so m4a and aac are missing. */
const DECODERS: Readonly<Record<string, (bytes: Uint8Array) => Decoded | Promise<Decoded>>> = {
  wav: (bytes) => decodeWav(bytes),
  flac: (bytes) => decodeFlac(bytes),
  ogg: (bytes) => decodeVorbis(bytes),
  mp3: (bytes) => decodeMp3(bytes),
};
export const DECODED_TYPES: readonly string[] = Object.keys(DECODERS);

export const extensionOf = (path: string): string =>
  path.slice(path.lastIndexOf(".") + 1).toLowerCase();

export const samplesOf = (signal: Signal): number => signal.channels[0]?.length ?? 0;
export const secondsOf = (signal: Signal): number => samplesOf(signal) / signal.rate;

export async function decode(path: string, bytes: Uint8Array): Promise<Signal> {
  const decoder = DECODERS[extensionOf(path)];
  if (!decoder) {
    throw new Error(`cannot be decoded here; use ${DECODED_TYPES.join(", ")} or list it in "keep"`);
  }
  const { channelData, sampleRate } = await decoder(bytes);
  const signal = { rate: sampleRate, channels: channelData };
  if (samplesOf(signal) === 0) throw new Error("it contains no sound, or is damaged");
  if (isCutOff(extensionOf(path), bytes, samplesOf(signal))) {
    throw new Error("it is cut off: the end of the file is missing; copy or save it again");
  }
  if (channelData.length > 2)
    throw new Error(`it has ${channelData.length} channels; save it in stereo`);
  return signal;
}

export function toMono({ rate, channels }: Signal): Signal {
  const [left, right] = channels;
  if (!left || !right) return { rate, channels };
  return { rate, channels: [left.map((value, i) => (value + (right[i] as number)) / 2)] };
}

/** Of libmp3lame. It would resample anything else without saying so. */
const MP3_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

/** What a decoder adds in front of an mp3 if it does not read how much the encoder added. */
export const MP3_DELAY = 576 + 529;

/** Variable bit rate; 0 is the best quality and 9 the smallest file. The decoded length is that of the signal. */
export async function toMp3(signal: Signal, quality: number): Promise<Uint8Array> {
  const { rate, channels } = signal;
  if (!MP3_RATES.includes(rate)) {
    throw new Error(`it has ${rate} samples per second; save it with 44100 or 48000`);
  }
  const encoder = await encodeMp3({ sampleRate: rate, channels: channels.length, quality });
  try {
    const parts = [encoder.encode([...channels]), encoder.flush()];
    const mp3 = new Uint8Array(Buffer.concat(parts));
    // The header tells decoders how many samples at both ends are not part of the sound.
    const header = encoder.head?.();
    if (header) mp3.set(header);
    const result = await decode("result.mp3", mp3);
    if (result.rate !== rate || samplesOf(result) !== samplesOf(signal)) {
      throw new Error(
        `the mp3 has ${samplesOf(result)} samples at ${result.rate} Hz instead of ${samplesOf(signal)} at ${rate} Hz; use a better "quality"`,
      );
    }
    return mp3;
  } finally {
    encoder.free();
  }
}

/** A mono sound comes out of both speakers, so it is as loud as the same signal in two channels. */
const asStereo = ({ channels }: Signal): Float32Array[] =>
  channels.length === 1 ? [channels[0]!, channels[0]!] : [...channels];

/** Integrated loudness in LUFS (ITU-R BS.1770-4), or undefined for silence. */
export function integratedLoudness(signal: Signal): number | undefined {
  return lufs(asStereo(signal), { fs: signal.rate }) ?? undefined;
}

/**
 * Loudness of the loudest 400 ms, for effects: the integrated loudness of a hit would depend on how long its tail is.
 * Shorter sounds count as if silence followed.
 */
export function peakLoudness(signal: Signal): number | undefined {
  const hop = Math.round(signal.rate / 10);
  const length = hop * 4;
  let loudest: number | undefined;
  for (let start = 0; start === 0 || start + length <= samplesOf(signal); start += hop) {
    const window = asStereo(signal).map((channel) => {
      const part = new Float32Array(length);
      part.set(channel.subarray(start, start + length));
      return part;
    });
    const loudness = lufs(window, { fs: signal.rate });
    if (loudness !== null && (loudest === undefined || loudness > loudest)) loudest = loudness;
  }
  return loudest;
}

/** The highest level between samples, in dBTP. */
export const peakOf = (signal: Signal): number =>
  truePeak([...signal.channels], { fs: signal.rate });
