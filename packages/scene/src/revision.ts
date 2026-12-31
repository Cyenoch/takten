import { hashString } from "@takten/math";

export function revisionOf(text: string): string {
  const hex = (n: number) => n.toString(16).padStart(8, "0");
  return hex(hashString(text, 0)) + hex(hashString(text, 1));
}
