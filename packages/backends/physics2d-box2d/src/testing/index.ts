/** Box2D for tests of other packages: a backend at once, without a platform. */
import { readFile } from "node:fs/promises";
import type { Physics2DBackend } from "@takten/physics2d";

import { backendOn } from "../backend";
import type { Box2DPhysics2DOptions } from "../index";
import { IMPORTS } from "../native";

const wasmBytes = await readFile(new URL("../../box2d.wasm", import.meta.url));
const wasm = new WebAssembly.Module(
  wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength),
);

/** A new instance for each call: each App needs one of its own. */
export const box2dForTests = ({ imageBytes }: Box2DPhysics2DOptions = {}): Physics2DBackend =>
  backendOn(new WebAssembly.Instance(wasm, IMPORTS), imageBytes);
