import { decodeEnvironment } from "@takten/assets";
import { Effect } from "effect";
import { BufferImageSource } from "pixi.js";
import { DataUtils, FloatType } from "three";
import { EXRLoader } from "three/addons/loaders/EXRLoader.js";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";

/** The scoped texture loader owns this shared, bottom-up image across device generations. */
export function environmentImage(path: string, bytes: Uint8Array) {
  return Effect.try({
    try() {
      const { width, height, data, flipY } = decodeEnvironment(path, bytes, {
        hdr: new HDRLoader().setDataType(FloatType),
        exr: new EXRLoader().setDataType(FloatType),
      });
      const resource = new Uint16Array(data.length);
      const pitch = width * 4;
      for (let y = 0; y < height; y++) {
        const row = (flipY ? height - 1 - y : y) * pitch;
        for (let x = 0; x < pitch; x++)
          resource[row + x] = DataUtils.toHalfFloat(
            Math.min(65504, Math.max(0, data[y * pitch + x]!)),
          );
      }
      const source = new BufferImageSource({
        label: path,
        resource,
        width,
        height,
        format: "rgba16float",
        alphaMode: "no-premultiply-alpha",
      });
      return { source, width, height };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(path + ": " + String(cause))),
  });
}
