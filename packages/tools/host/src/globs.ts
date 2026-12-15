/** Whether one of the patterns matches the path, which has forward slashes. */
export const matchesAny = (patterns: readonly string[], path: string): boolean =>
  patterns.some((pattern) => new Bun.Glob(pattern).match(path));
