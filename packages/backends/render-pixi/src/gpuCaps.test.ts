import { expect, test } from "bun:test";
import type { Renderer } from "pixi.js";
import { gpuCaps } from "./gpuCaps";

test("WebGL2 only reads the anisotropy limit when the extension is available", () => {
  const extension = { MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff };
  let supported = false;
  const gl = {
    getExtension: (name: string) =>
      supported && name === "EXT_texture_filter_anisotropic" ? extension : null,
    getParameter(name: number) {
      if (!supported || name !== extension.MAX_TEXTURE_MAX_ANISOTROPY_EXT)
        throw new Error("unsupported WebGL2 parameter " + name);
      return 2;
    },
  };
  const renderer = { name: "webgl", gl } as unknown as Renderer;
  expect(gpuCaps(renderer, "web").maxAnisotropy).toBe(1);
  supported = true;
  expect(gpuCaps(renderer, "web").maxAnisotropy).toBe(2);
  expect(gpuCaps({ name: "webgpu" } as Renderer, "web").maxAnisotropy).toBe(16);
});
