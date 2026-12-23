export const defaultFraming = { height: 6, pitch: 0 };

/** Reviewed billboards face a centered camera on the positive Z side of the subject. */
export function orthographicCamera({ height, pitch } = defaultFraming) {
  return {
    position: [0, -10 * Math.sin(pitch), 10 * Math.cos(pitch)],
    target: [0, 0, 0],
    orthographicHeight: height,
  } as const;
}
