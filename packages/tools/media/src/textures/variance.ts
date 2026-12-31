import { boxMip } from "@takten/build";
import type { Pixels } from "./astc";

/** Keep the unnormalized first moment for the next level, even after writing a unit tangent normal. */
export function varianceMips(normal: Pixels, metallicRoughness: Pixels) {
  let { width, height } = normal;
  if (width !== metallicRoughness.width || height !== metallicRoughness.height)
    throw new Error("normal variance requires matching map dimensions");
  const normals = [normal],
    roughness = [metallicRoughness];
  let means = new Float32Array(width * height * 4);
  for (let i = 0; i < means.length; i += 4) {
    const x = normal.data[i]! / 127.5 - 1,
      y = normal.data[i + 1]! / 127.5 - 1,
      z = normal.data[i + 2]! / 127.5 - 1;
    const inverse = 1 / Math.hypot(x, y, z);
    means[i] = x * inverse;
    means[i + 1] = y * inverse;
    means[i + 2] = z * inverse;
    means[i + 3] = normal.data[i + 3]!;
  }
  let base = metallicRoughness.data;
  while (width > 1 || height > 1) {
    means = boxMip(means, width, height, false);
    base = boxMip(base, width, height, false);
    width = Math.max(1, width >> 1);
    height = Math.max(1, height >> 1);
    const n = new Uint8Array(means.length),
      r = new Uint8Array(base);
    for (let i = 0; i < means.length; i += 4) {
      const len = Math.hypot(means[i]!, means[i + 1]!, means[i + 2]!);
      if (len < 1e-4) n.set([128, 128, 255], i);
      else for (let k = 0; k < 3; k++) n[i + k] = Math.round(127.5 * (1 + means[i + k]! / len));
      n[i + 3] = Math.round(means[i + 3]!);
      if (len >= 1 - 1e-7) continue;
      const variance = (1 - len) / Math.max(1e-4, len);
      const alpha = (base[i + 1]! / 255) ** 2;
      r[i + 1] = Math.round(255 * Math.sqrt(Math.sqrt(Math.min(1, alpha * alpha + 2 * variance))));
    }
    normals.push({ width, height, data: n });
    roughness.push({ width, height, data: r });
  }
  return { normals, roughness };
}
