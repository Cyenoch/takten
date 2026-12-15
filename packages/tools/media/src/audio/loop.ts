import type { Signal } from "./signal";

/** -60 dBFS: nothing one hears next to music. */
const SILENCE = 0.001;
/** Longest silence at the seam that nobody notices. */
const MAX_GAP_SECONDS = 0.02;
/** How much longer than the rests of the music a silence at the seam has to be. */
const REST_FACTOR = 1.25;
/** Smallest jump from one sample to the next that can click, and how much bigger than its surroundings it has to be. */
const MIN_CLICK = 0.03;
const CLICK_FACTOR = 2.5;
const SURROUNDINGS_SECONDS = 0.05;

const isSilentAt = (channels: readonly Float32Array[], i: number): boolean =>
  channels.every((channel) => Math.abs(channel[i] as number) < SILENCE);

/** Silent samples around the seam, and the longest silence elsewhere: music can have rests. */
function silences(channels: readonly Float32Array[], start: number, end: number) {
  let head = 0;
  while (start + head < end && isSilentAt(channels, start + head)) head++;
  let tail = 0;
  while (end - tail > start + head && isSilentAt(channels, end - tail - 1)) tail++;
  let longest = 0;
  let current = 0;
  for (let i = start + head; i < end - tail; i++) {
    current = isSilentAt(channels, i) ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  return { seam: head + tail, longest };
}

/** Largest step between neighbouring samples from `from` up to `to`. */
function largestStep(channel: Float32Array, from: number, to: number): number {
  let largest = 0;
  for (let i = from + 1; i < to; i++) {
    largest = Math.max(largest, Math.abs((channel[i] as number) - (channel[i - 1] as number)));
  }
  return largest;
}

/**
 * What one hears when the part from `start` to `end` (samples) repeats. Empty if it is seamless. `original` is what an
 * encoded signal was made from: encoders add noise around a cut, which would hide it from the comparison.
 */
export function loopProblems(
  { rate, channels }: Signal,
  start: number,
  end: number,
  original: Signal,
): string[] {
  const problems: string[] = [];
  const { seam } = silences(channels, start, end);
  const { longest } = silences(original.channels, start, end);
  if (seam > MAX_GAP_SECONDS * rate && seam > REST_FACTOR * longest) {
    problems.push(`a gap of ${Math.round((seam / rate) * 1000)} ms where it starts over`);
  }
  const near = Math.min(Math.round(SURROUNDINGS_SECONDS * rate), end - start);
  // The mp3 decoder returns two channels also for mono.
  for (const [i, clean] of original.channels.entries()) {
    const channel = channels[i] as Float32Array;
    const jump = Math.abs((channel[start] as number) - (channel[end - 1] as number));
    const usual = Math.max(
      largestStep(clean, start, start + near),
      largestStep(clean, end - near, end),
    );
    if (jump > MIN_CLICK && jump > CLICK_FACTOR * usual) {
      problems.push(
        `a click where it starts over: the level jumps by ${jump.toFixed(2)}, and nearby by ${usual.toFixed(2)} at most`,
      );
      break;
    }
  }
  return problems;
}
