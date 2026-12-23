import type { GameRun } from "@takten/build/testing";

// Held keyboard transitions at 60 Hz. The tools sample these through the live input plugin.
interface Segment {
  steps: number;
  keys: Record<string, boolean>;
  shot?: string;
}
export const loading: readonly Segment[] = [
  { steps: 40, keys: {}, shot: "pier" },
  { steps: 50, keys: { KeyW: true } },
  { steps: 35, keys: { KeyW: false }, shot: "gate" },
];
export const crossing: readonly Segment[] = [
  { steps: 132, keys: { KeyD: true } },
  { steps: 90, keys: { KeyD: false }, shot: "lift" },
  { steps: 37, keys: { KeyD: true, Space: true } },
  { steps: 22, keys: { KeyD: false, Space: false }, shot: "roof" },
  { steps: 22, keys: { KeyF: true }, shot: "beacon" },
  { steps: 4, keys: { KeyF: false } },
];

export const route = [...loading, ...crossing];

export function play(
  game: GameRun,
  advance = () => game.step(),
  segments: readonly Segment[] = route,
) {
  for (const { steps, keys } of segments) {
    for (const [code, down] of Object.entries(keys)) {
      game.platform.input.emit({ type: down ? "keydown" : "keyup", code });
    }
    for (let i = 0; i < steps; i++) advance();
  }
}
