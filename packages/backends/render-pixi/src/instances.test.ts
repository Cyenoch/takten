import { expect, test } from "bun:test";
import type { Geometry, Shader, WebGLRenderer } from "pixi.js";

import { bindQuadsAt, destroyQuads, quadInstances, uploadGeometry } from "./instances";
import { withHeadlessDomAdapter } from "./renderTestHarness";

/** A renderer that says which geometry a draw would use, and counts what it costs to say where it starts. */
function recorder() {
  const state = { tick: 1, pointed: 0, bound: undefined as Geometry | undefined };
  const webgl = {
    get tick() {
      return state.tick;
    },
    gl: {
      FLOAT: 0x1406,
      UNSIGNED_BYTE: 0x1401,
      vertexAttribPointer: () => {
        state.pointed++;
      },
    },
    buffer: { bind() {} },
    geometry: {
      bind(geometry: Geometry) {
        state.bound = geometry;
      },
    },
  } as unknown as WebGLRenderer;
  const shader = {
    glProgram: { _attributeData: { aRect: { location: 1 }, aColor: { location: 2 } } },
  } as unknown as Shader;
  return { state, webgl, shader };
}

const firstOf = (geometry: Geometry | undefined): number => {
  const { offset = 0, stride = 1 } = geometry?.attributes["aRect"] ?? {};
  return offset / stride;
};

test("packed colours retain all bits and unchanged NaN patterns do not trigger uploads", () => {
  withHeadlessDomAdapter(() => {
    const quads = quadInstances({ aColor: "unorm8x4" });
    const { buffer } = quads;
    const colors = new Uint32Array([0, 0xffffffff, 0]);
    const batch = new Float32Array(colors.buffer, 4, 2);
    uploadGeometry(buffer, batch, 2);
    let updates = 0;
    buffer.on("update", () => updates++);
    uploadGeometry(buffer, batch, 2);
    expect(updates).toBe(0);
    colors[2] = 0x80000000;
    uploadGeometry(buffer, batch, 2);
    expect(updates).toBe(1);
    expect(new Uint32Array(buffer.data.buffer)).toEqual(colors.subarray(1));
    destroyQuads(quads);
  });
});

test("a draw that starts at another quad binds a geometry that begins there, the same one every frame, and points nothing anew", () => {
  withHeadlessDomAdapter(() => {
    const quads = quadInstances({ aRect: 4, aColor: "unorm8x4" });
    const { state, webgl, shader } = recorder();
    const seen = new Map<number, Geometry | undefined>();
    for (let frame = 0; frame < 3; frame++) {
      state.tick++;
      for (const first of [0, 7, 30, 7]) {
        bindQuadsAt(webgl, quads, shader, first);
        expect(firstOf(state.bound)).toBe(first);
        if (frame > 0) expect(state.bound).toBe(seen.get(first));
        seen.set(first, state.bound);
      }
    }
    expect(seen.get(0)).toBe(quads.geometry);
    expect(state.pointed).toBe(0);
    destroyQuads(quads);
  });
});

test("more starts than are kept are pointed at one by one, and those that no frame uses any more make room", () => {
  withHeadlessDomAdapter(() => {
    const quads = quadInstances({ aRect: 4, aColor: "unorm8x4" });
    const { state, webgl, shader } = recorder();
    state.tick++;
    for (let first = 1; first <= 80; first++) bindQuadsAt(webgl, quads, shader, first);
    // Two attributes for each of the 16 starts that found no room; the first quads are untouched by it.
    expect(state.pointed).toBe(32);
    expect(state.bound).not.toBe(quads.geometry);
    bindQuadsAt(webgl, quads, shader, 0);
    expect(firstOf(state.bound)).toBe(0);

    // Two frames later none of them was used again: new starts take their room.
    state.tick += 2;
    state.pointed = 0;
    for (let first = 101; first <= 140; first++) {
      bindQuadsAt(webgl, quads, shader, first);
      expect(firstOf(state.bound)).toBe(first);
    }
    expect(state.pointed).toBe(0);
    destroyQuads(quads);
  });
});
