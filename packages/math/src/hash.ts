import { xxHash32Words } from "@takten/ecs";

export { xxHash32Words };

/**
 * xxHash32 of a string's UTF-16 code units, two per word. Same result on every engine.
 * Not UTF-8: mini games have no TextEncoder.
 */
export function hashString(text: string, seed = 0): number {
  const words = new Uint32Array(Math.ceil(text.length / 2) + 1);
  for (let i = 0; i < text.length; i++) {
    const at = i >> 1;
    words[at] = (words[at] ?? 0) | (text.charCodeAt(i) << ((i & 1) * 16));
  }
  // The last word holds the length, so "a" and "a\0" hash differently.
  words[words.length - 1] = text.length;
  return xxHash32Words(words, seed);
}
