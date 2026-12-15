/** What colors mean on the canvas (Catppuccin Mocha). A preview of what is not applied yet has them at about half the alpha. */
export const canvasColor = {
  /** Selected, or what the tool works on (Mocha blue). */
  accent: 0x89b4fa,
  /** Pointed out, without being selected: the cause of something, the entities of a step (Mocha sky). */
  mark: 0x89dceb,
  /** It failed, or goes away (Mocha red). */
  danger: 0xf38ba8,
  /** Shapes that physics sees, always as a dashed line. Nothing else has this color or is dashed (Mocha green). */
  collision: 0xa6e3a1,
  /** Transform gizmo X axis (Mocha red). */
  axisX: 0xf38ba8,
  /** Transform gizmo Y axis (Mocha green). */
  axisY: 0xa6e3a1,
  /** Time-travel ghost trajectory fork marker (Mocha peach). */
  fork: 0xfab387,
} as const;
