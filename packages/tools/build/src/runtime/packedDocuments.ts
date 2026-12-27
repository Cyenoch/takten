import { base64ToBytes } from "@takten/replay/encoding";
import { strFromU8, unzlibSync } from "fflate";
import type { GameAppOptions } from "./createGameApp";

/** The main package restores its compiled scene snapshot before game configuration. */
export function unpackDocuments(
  data: string,
  bytes: number,
): Pick<GameAppOptions, "documents" | "navigation3D"> {
  const payload = unzlibSync(base64ToBytes(data), { out: new Uint8Array(bytes) });
  return JSON.parse(strFromU8(payload));
}
