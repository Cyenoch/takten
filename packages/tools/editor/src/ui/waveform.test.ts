import { expect, test } from "bun:test";
import { waveformPeaks, clipWaveform } from "./waveform";

test("a trimmed, sped-up sound keeps both channels, silent gaps and the end of the source", () => {
  const waveform = {
    duration: 4,
    peaks: waveformPeaks(
      [
        new Float32Array([0, 0, 0.25, 0, 0, 0, 0, 0]),
        new Float32Array([1, 0, 0, -0.5, 0, 0, 0, 0.75]),
      ],
      8,
    ),
  };
  expect([...waveform.peaks]).toEqual([1, 0, 0.25, 0.5, 0, 0, 0, 0.75]);
  const cropped = clipWaveform(waveform, 1, 2);
  expect(cropped(0, 0.25)).toBe(0.25);
  expect(cropped(0, 0.5)).toBe(0.5);
  expect(cropped(0.5, 1.25)).toBe(0);
  expect(cropped(1.25, 1.5)).toBe(0.75);
  expect(cropped(1.5, 2)).toBe(0);
});
