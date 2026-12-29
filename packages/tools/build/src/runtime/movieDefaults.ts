/** Shared framing and seed for timeline preview and export. */
export const MOVIE_DEFAULTS = {
  width: 1920,
  height: 1080,
  seed: 2026,
  fps: (stepRate: number) => Math.min(30, stepRate),
} as const;
