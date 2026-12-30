export const route: readonly [number, Record<string, boolean>, string][] = [
  [20, {}, "plan"],
  [1, { bridge: true }, ""],
  [24, { bridge: false }, "bridges"],
  [1, { select: true }, ""],
  [1, { select: false, bridge: true }, ""],
  [18, { bridge: false }, ""],
  [1, { port: true }, ""],
  [124, { port: false }, "market"],
  [280, {}, "delivery"],
  [580, {}, ""],
  [200, {}, "fleet"],
];
