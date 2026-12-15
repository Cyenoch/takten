import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { builtinPhysics2d } from "@takten/physics2d-builtin";

import { backendOn } from "../src/backend";
import { IMPORTS } from "../src/native";
import type { Engine } from "./engine";
import { inEcs } from "./inEcs";

// A bundle for another runtime is somewhere else and has to be told.
const wasm = new WebAssembly.Module(
  new Uint8Array(
    await readFile(process.env.BOX2D_WASM ?? resolve(import.meta.dirname, "../box2d.wasm")),
  ),
);

export const ENGINES: Record<string, Engine> = {
  builtin: inEcs(() => builtinPhysics2d({ maxContacts: 8192 })),
  box2d: inEcs((maxEntities) =>
    backendOn(new WebAssembly.Instance(wasm, IMPORTS), Math.max(2_000_000, 1200 * maxEntities)),
  ),
};
