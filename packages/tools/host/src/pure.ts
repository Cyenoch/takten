/**
 * Browser-safe pure value and text helpers shared across host runtime modules and browser-safe subpaths.
 */

/** Compares two strings by UTF-16 code unit order (`-1`, `0`, `1`). */
export function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Returns true when `value` is a non-null, non-array object record. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns true when `value` contains any ASCII control character (`0x00..0x1F` or `0x7F`). */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
