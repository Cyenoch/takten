export interface Waveform {
  readonly duration: number;
  readonly peaks: readonly number[];
}

/** Preserve isolated transients in any channel, including channels in opposite phase. */
export function waveformPeaks(
  channels: readonly (Float32Array | readonly number[])[],
  count: number,
): number[] {
  const peaks = Array<number>(count).fill(0);
  for (const samples of channels) {
    const bucket = samples.length / count;
    for (let i = 0; i < count; i++) {
      const start = Math.floor(i * bucket);
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * bucket)));
      let peak = peaks[i]!;
      for (let j = start; j < end; j++) peak = Math.max(peak, Math.abs(samples[j]!));
      peaks[i] = peak;
    }
  }
  return peaks;
}

/** A pixel spans [from, to) seconds relative to the start of the placed clip. */
export function clipWaveform({ duration, peaks }: Waveform, offset: number, rate: number) {
  const scale = peaks.length / duration;
  return (from: number, to: number) => {
    const start = Math.max(0, Math.floor((offset + from * rate) * scale));
    const end = Math.min(peaks.length, Math.ceil((offset + to * rate) * scale));
    let peak = 0;
    for (let i = start; i < end; i++) peak = Math.max(peak, peaks[i]!);
    return peak;
  };
}
