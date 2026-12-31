import type { PhysicalResourceLedger } from "@takten/render";
import { RectAreaLightTexturesLib } from "three/addons/lights/RectAreaLightTexturesLib.js";
import { RectAreaLightUniformsLib } from "three/addons/lights/RectAreaLightUniformsLib.js";
import type { SpatialDevice } from "./device";
import { bytesOf } from "./measure";

type Tables = ReturnType<typeof RectAreaLightTexturesLib.init>;
let tables: Tables | undefined;

/** Three shares the CPU descriptors. Each renderer uploads its own pair and frees it on disposal. */
export function prepareAreaLights(
  renderer: SpatialDevice["renderer"],
  filterable: boolean,
  setLTC?: (tables: Tables) => void,
) {
  if (!tables) {
    // r188's uniform initializer calls RectAreaLightTexturesLib.init(). Its declarations
    // describe the resulting static fields only on the return type of init().
    RectAreaLightUniformsLib.init();
    tables = RectAreaLightTexturesLib as typeof RectAreaLightTexturesLib & Tables;
  }
  setLTC?.(tables);
  const pair = filterable
    ? [tables.LTC_FLOAT_1, tables.LTC_FLOAT_2]
    : [tables.LTC_HALF_1, tables.LTC_HALF_2];
  for (const texture of pair) renderer.initTexture(texture);
  const ids: number[] = [];
  return {
    bytes: bytesOf(pair[0]!) + bytesOf(pair[1]!),
    track(ledger?: PhysicalResourceLedger) {
      if (!ledger?.tracking) return;
      for (const [i, texture] of pair.entries()) {
        if (!ledger.isLive(ids[i]))
          ids[i] = ledger.create({
            resourceClass: "texture",
            owner: "spatial.areaLights",
            bytes: bytesOf(texture),
          });
      }
    },
    release(ledger?: PhysicalResourceLedger) {
      for (const id of ids) ledger?.release(id);
    },
  };
}
