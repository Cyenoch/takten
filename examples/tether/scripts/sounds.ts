/** Synthesizes the sounds: `bun scripts/sounds.ts` in this folder writes assets/*.wav. */
import { createRng } from "@takten/math";

const RATE = 44100;
const TAU = Math.PI * 2;
const random = createRng(7);
const noise = () => random() * 2 - 1;

type Voice = (t: number) => number;

/** `seconds` long, with the loudest sample at `peak`. */
async function write(name: string, seconds: number, peak: number, voice: Voice): Promise<void> {
  const count = Math.round(seconds * RATE);
  const samples = Float64Array.from({ length: count }, (_, i) => {
    const fadeOut = Math.min(1, (count - i) / (RATE * 0.01));
    return voice(i / RATE) * fadeOut;
  });
  const loudest = samples.reduce((most, s) => Math.max(most, Math.abs(s)), 0);
  const bytes = new DataView(new ArrayBuffer(44 + count * 2));
  const text = (at: number, value: string) =>
    [...value].forEach((c, i) => bytes.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  bytes.setUint32(4, 36 + count * 2, true);
  text(8, "WAVEfmt ");
  bytes.setUint32(16, 16, true);
  bytes.setUint16(20, 1, true);
  bytes.setUint16(22, 1, true);
  bytes.setUint32(24, RATE, true);
  bytes.setUint32(28, RATE * 2, true);
  bytes.setUint16(32, 2, true);
  bytes.setUint16(34, 16, true);
  text(36, "data");
  bytes.setUint32(40, count * 2, true);
  samples.forEach((s, i) => bytes.setInt16(44 + i * 2, (s / loudest) * peak * 32767, true));
  await Bun.write(new URL(`../assets/${name}.wav`, import.meta.url), bytes.buffer as ArrayBuffer);
}

/** A tone that falls from `from` to `to` Hz. */
const drop = (t: number, from: number, to: number, fall: number) =>
  Math.sin(TAU * (to * t + ((from - to) * (1 - Math.exp(-t * fall))) / fall));
const decay = (t: number, seconds: number) => Math.exp(-t / seconds);

await write("hit", 0.4, 0.9, (t) => {
  const thump = drop(t, 320, 55, 28) * decay(t, 0.1);
  const crack = noise() * decay(t, 0.018);
  return thump + crack * 0.8;
});
// Partials of a struck bar, not of a string, so it sounds like metal.
await write("clash", 0.45, 0.6, (t) => {
  const bar = [1, 2.76, 5.4, 8.93].reduce(
    (sum, ratio, i) => sum + (Math.sin(TAU * 620 * ratio * t) * decay(t, 0.12 / (i + 1))) / (i + 1),
    0,
  );
  return bar + noise() * decay(t, 0.006) * 0.6;
});
await write("bump", 0.16, 0.5, (t) => drop(t, 180, 70, 40) * decay(t, 0.035));
await write("tick", 0.12, 0.45, (t) => Math.sin(TAU * 520 * t) * decay(t, 0.03));
await write("go", 0.35, 0.55, (t) => {
  const tone = Math.sin(TAU * 1040 * t) + 0.4 * Math.sin(TAU * 1560 * t);
  return tone * decay(t, 0.09);
});
const CHORD = [523.25, 659.25, 783.99, 1046.5];
await write("win", 0.9, 0.6, (t) =>
  CHORD.reduce((sum, hz, i) => {
    const since = t - i * 0.08;
    if (since < 0) return sum;
    const tone = Math.sin(TAU * hz * since) + 0.25 * Math.sin(TAU * hz * 2 * since);
    return sum + tone * decay(since, 0.2);
  }, 0),
);
