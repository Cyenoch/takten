import { LinearToSRGB, SRGBToLinear } from "three/src/math/ColorManagement.js";

const linearLight = Float64Array.from({ length: 256 }, (_, i) => SRGBToLinear(i / 255));

/** Box filter the full source footprint. Keep alpha independent of the color or data channels. */
export function nativeMipmaps(pixels: Uint8Array, width: number, height: number, srgb: boolean) {
  const levels = [pixels];
  const sum = new Float64Array(4);
  while (width > 1 || height > 1) {
    const w = Math.max(1, Math.floor(width / 2));
    const h = Math.max(1, Math.floor(height / 2));
    const next = new Uint8Array(w * h * 4);
    // Measure overlap in integer units. For 5 → 2, both output texels get half
    // the middle input texel. A fixed 2x2 average would also drop the last column.
    for (let y = 0; y < h; y++) {
      const top = y * height;
      const bottom = top + height;
      for (let x = 0; x < w; x++) {
        const left = x * width;
        const right = left + width;
        sum.fill(0);
        for (let v = Math.floor(top / h); v * h < bottom; v++) {
          const dy = Math.min(bottom, (v + 1) * h) - Math.max(top, v * h);
          for (let u = Math.floor(left / w); u * w < right; u++) {
            const dx = Math.min(right, (u + 1) * w) - Math.max(left, u * w);
            const start = (v * width + u) * 4;
            for (let k = 0; k < 4; k++) {
              const code = pixels[start + k]!;
              sum[k] = sum[k]! + dx * dy * (srgb && k < 3 ? linearLight[code]! : code);
            }
          }
        }
        for (let k = 0; k < 4; k++) {
          const mean = sum[k]! / (width * height);
          next[(y * w + x) * 4 + k] = Math.round(srgb && k < 3 ? LinearToSRGB(mean) * 255 : mean);
        }
      }
    }
    levels.push(next);
    pixels = next;
    width = w;
    height = h;
  }
  return levels;
}
