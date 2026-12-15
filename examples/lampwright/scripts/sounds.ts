/** Synthesizes every sound: `bun scripts/sounds.ts` in this folder writes assets/*.wav. */
import { createRng } from "@takten/math";

const RATE = 22050;
const random = createRng(23);
const sine = (hz: number, t: number) => Math.sin(Math.PI * 2 * hz * t);
const fade = (t: number, seconds: number) => Math.exp(-t / seconds);
/** 0 to 1 and back over `seconds`. */
const swell = (t: number, seconds: number) => Math.sin(Math.PI * Math.min(1, t / seconds)) ** 2;

/** Noise without what is above `hz(t)`. */
function wind(hz: (t: number) => number): (t: number) => number {
  let low = 0;
  let lower = 0;
  return (t) => {
    const k = 1 - Math.exp((-2 * Math.PI * hz(t)) / RATE);
    low += (random() * 2 - 1 - low) * k;
    lower += (low - lower) * k;
    return lower;
  };
}

/** A tone that slides from `from` to `to` Hz. */
function slide(from: number, to: number, seconds: number): (t: number) => number {
  let phase = 0;
  return (t) => {
    phase += (to + (from - to) * fade(t, seconds)) / RATE;
    return Math.sin(phase * Math.PI * 2);
  };
}

async function write(name: string, seconds: number, peak: number, voice: (t: number) => number) {
  const count = Math.round(seconds * RATE);
  const samples = Float64Array.from({ length: count }, (_, i) => voice(i / RATE));
  const loudest = samples.reduce((most, s) => Math.max(most, Math.abs(s)), 0);
  const file = new DataView(new ArrayBuffer(44 + count * 2));
  const words: readonly (readonly [number, string | number])[] = [
    [0, "RIFF"],
    [4, 36 + count * 2],
    [8, "WAVE"],
    [12, "fmt "],
    [16, 16],
    [20, 0x10001], // PCM, one channel
    [24, RATE],
    [28, RATE * 2],
    [32, 0x100002], // two bytes per sample, 16 bits
    [36, "data"],
    [40, count * 2],
  ];
  for (const [at, word] of words) {
    if (typeof word === "number") file.setUint32(at, word, true);
    else for (let i = 0; i < 4; i++) file.setUint8(at + i, word.charCodeAt(i));
  }
  samples.forEach((s, i) => file.setInt16(44 + i * 2, (s / loudest) * peak * 32767, true));
  await Bun.write(new URL(`../assets/${name}.wav`, import.meta.url), file.buffer as ArrayBuffer);
}

const gust = wind((t) => 600 + 2600 * swell(t, 0.2));
await write("strike", 0.22, 0.5, (t) => gust(t) * swell(t, 0.2));

const rush = wind((t) => 1800 * fade(t, 0.12) + 200);
await write("dash", 0.32, 0.5, (t) => rush(t) * swell(t, 0.3));

const knock = slide(420, 90, 0.03);
const crack = wind(() => 5000);
await write("hit", 0.25, 0.8, (t) => knock(t) * fade(t, 0.05) + crack(t) * fade(t, 0.015) * 2);

const drop = slide(300, 70, 0.09);
await write("hurt", 0.45, 0.85, (t) => (drop(t) + 0.4 * sine(58, t)) * fade(t, 0.13));

const boom = slide(150, 34, 0.07);
const rubble = wind((t) => 1400 * fade(t, 0.2) + 120);
await write("slam", 0.9, 0.95, (t) => boom(t) * fade(t, 0.22) + rubble(t) * fade(t, 0.18) * 2.5);

/** Struck glass: partials that are not multiples. */
const glass = (hz: number, t: number) =>
  t < 0
    ? 0
    : sine(hz, t) * fade(t, 0.5) +
      0.4 * sine(hz * 2.76, t) * fade(t, 0.16) +
      0.15 * sine(hz * 5.4, t) * fade(t, 0.05);
await write("light", 1.3, 0.6, (t) =>
  [392, 587.33, 783.99].reduce((sum, hz, i) => sum + glass(hz, t - i * 0.07), 0),
);
await write("dawn", 3, 0.7, (t) =>
  [293.66, 440, 587.33, 739.99, 880].reduce((sum, hz, i) => sum + glass(hz, t - i * 0.16), 0),
);

const creak = slide(90, 160, 0.4);
const grind = wind((t) => 500 + 300 * sine(13, t));
await write(
  "gate",
  1,
  0.7,
  (t) =>
    (creak(t) * 0.3 + grind(t) * 3) * swell(t, 0.9) + sine(64, t) * fade(Math.abs(t - 0.82), 0.04),
);

// A room hum. All parts fit a whole number of times, and the noise crosses over into its own start, so it loops.
const LOOP = 8;
const draught = wind(() => 260);
const air = Float64Array.from({ length: (LOOP + 1) * RATE }, (_, i) => draught(i / RATE));
await write("ambience", LOOP, 0.5, (t) => {
  const i = Math.round(t * RATE);
  const start = Math.min(1, t);
  const noise = air[i]! * start + (start < 1 ? air[i + LOOP * RATE]! * (1 - start) : 0);
  const chord = [73.5, 110, 146.75, 220].reduce(
    (sum, hz, n) => sum + sine(hz, t) * (0.6 + 0.4 * sine((n + 1) / LOOP, t)) * 0.12,
    0,
  );
  return noise * 2 + chord;
});
