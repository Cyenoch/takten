import { describe, expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";

import {
  buildRenderGraph,
  headlessRender,
  qualityRenderProfile,
  Render,
  type RenderFeature,
} from "./index";

describe("RenderGraph", () => {
  test("culls dead passes and dead transient textures unreachable from final output", () => {
    const executed: string[] = [];
    const graph = buildRenderGraph((builder, output) => {
      const deadA = builder.createTexture("deadA", {
        width: 128,
        height: 128,
        resolution: 1,
        format: "rgba8unorm",
      });
      const deadB = builder.createTexture("deadB", {
        width: 128,
        height: 128,
        resolution: 1,
        format: "rgba8unorm",
      });
      const liveTex = builder.createTexture("liveTex", {
        width: 256,
        height: 256,
        resolution: 1,
        format: "rgba16float",
      });

      builder.declarePass({
        name: "deadProducer",
        reads: [],
        writes: [deadA],
        execute: () => executed.push("deadProducer"),
      });
      builder.declarePass({
        name: "deadConsumer",
        reads: [deadA],
        writes: [deadB],
        execute: () => executed.push("deadConsumer"),
      });
      builder.declarePass({
        name: "scene",
        reads: [],
        writes: [liveTex],
        execute: () => executed.push("scene"),
      });
      builder.declarePass({
        name: "present",
        reads: [liveTex],
        writes: [output],
        execute: () => executed.push("present"),
      });
    });

    expect(graph.culledPassCount).toBe(2);
    expect(graph.passes.map((p) => p.name)).toEqual(["scene", "present"]);
    expect(graph.textures.map((t) => t.debugName)).toEqual(["liveTex"]);
    for (const pass of graph.passes) {
      pass.execute({ texture: () => undefined as never });
    }
    expect(executed).toEqual(["scene", "present"]);
  });

  test("preserves read-modify-write chains and culls overwritten earlier writers", () => {
    const graph = buildRenderGraph((builder, output) => {
      const pic = builder.createTexture("picture", {
        width: 320,
        height: 180,
        resolution: 1,
        format: "rgba16float",
      });
      const light = builder.createTexture("light", {
        width: 160,
        height: 90,
        resolution: 1,
        format: "rgba16float",
      });

      builder.declarePass({
        name: "staleWrite",
        reads: [],
        writes: [pic],
        execute: () => {},
      });
      builder.declarePass({
        name: "drawWorld",
        reads: [],
        writes: [pic],
        execute: () => {},
      });
      builder.declarePass({
        name: "drawLights",
        reads: [],
        writes: [light],
        execute: () => {},
      });
      builder.declarePass({
        name: "blendLights",
        reads: [light, pic],
        writes: [pic],
        execute: () => {},
      });
      builder.declarePass({
        name: "post",
        reads: [pic],
        writes: [output],
        execute: () => {},
      });
    });

    expect(graph.passes.map((p) => p.name)).toEqual([
      "drawWorld",
      "drawLights",
      "blendLights",
      "post",
    ]);
    expect(graph.culledPassCount).toBe(1);
    const picMeta = graph.textures.find((t) => t.debugName === "picture")!;
    const lightMeta = graph.textures.find((t) => t.debugName === "light")!;
    expect([picMeta.firstPass, picMeta.lastPass]).toEqual([0, 3]);
    expect([lightMeta.firstPass, lightMeta.lastPass]).toEqual([1, 2]);
  });

  test("aliases non-overlapping transient textures with identical physical specs and separates overlapping ones", () => {
    const graph = buildRenderGraph((builder, output) => {
      const pic = builder.createTexture("picture", {
        width: 640,
        height: 360,
        resolution: 1,
        format: "rgba16float",
        scaleMode: "linear",
      });
      const layer = builder.createTexture("layer", {
        width: 640,
        height: 360,
        resolution: 1,
        format: "rgba16float",
        scaleMode: "linear",
      });
      const light = builder.createTexture("light", {
        width: 320,
        height: 180,
        resolution: 1,
        format: "rgba16float",
        scaleMode: "linear",
      });
      const bloom0 = builder.createTexture("bloom0", {
        width: 320,
        height: 180,
        resolution: 1,
        format: "rgba16float",
        scaleMode: "linear",
      });
      const post0 = builder.createTexture("post0", {
        width: 640,
        height: 360,
        resolution: 1,
        format: "rgba16float",
        scaleMode: "linear",
      });
      const post1 = builder.createTexture("post1", {
        width: 640,
        height: 360,
        resolution: 1,
        format: "rgba16float",
        scaleMode: "linear",
      });

      builder.declarePass({ name: "drawBase", reads: [], writes: [pic], execute: () => {} });
      builder.declarePass({ name: "drawLayer", reads: [], writes: [layer], execute: () => {} });
      builder.declarePass({ name: "drawLight", reads: [], writes: [light], execute: () => {} });
      builder.declarePass({
        name: "compLight",
        reads: [light, layer],
        writes: [layer],
        execute: () => {},
      });
      builder.declarePass({
        name: "copyLayer",
        reads: [layer, pic],
        writes: [pic],
        execute: () => {},
      });
      builder.declarePass({
        name: "bloomPre",
        reads: [pic],
        writes: [bloom0],
        execute: () => {},
      });
      builder.declarePass({
        name: "stage0",
        reads: [pic, bloom0],
        writes: [post0],
        execute: () => {},
      });
      builder.declarePass({
        name: "stage1",
        reads: [post0],
        writes: [post1],
        execute: () => {},
      });
      builder.declarePass({
        name: "stage2",
        reads: [post1],
        writes: [output],
        execute: () => {},
      });
    });

    const byName = new Map(graph.textures.map((t) => [t.debugName, t]));
    // picture [0, 6] overlaps post0 [6, 7], so they must not alias.
    expect(byName.get("picture")!.aliasSlot).not.toBe(byName.get("post0")!.aliasSlot);
    // layer [1, 4] finishes before post0 [6, 7] starts -> aliases post0.
    expect(byName.get("post0")!.aliasSlot).toBe(byName.get("layer")!.aliasSlot);
    // picture [0, 6] finishes at pass 6 before post1 [7, 8] starts -> aliases post1.
    expect(byName.get("post1")!.aliasSlot).toBe(byName.get("picture")!.aliasSlot);
    // light [2, 3] finishes before bloom0 [5, 6] starts -> aliases bloom0.
    expect(byName.get("bloom0")!.aliasSlot).toBe(byName.get("light")!.aliasSlot);
    expect(graph.physicalSlotCount).toBe(3);
  });

  test("does not alias textures whose scaleMode or format differ", () => {
    const graph = buildRenderGraph((builder, output) => {
      const a = builder.createTexture("nearestTex", {
        width: 128,
        height: 128,
        resolution: 1,
        format: "rgba8unorm",
        scaleMode: "nearest",
      });
      const b = builder.createTexture("linearTex", {
        width: 128,
        height: 128,
        resolution: 1,
        format: "rgba8unorm",
        scaleMode: "linear",
      });
      builder.declarePass({ name: "p1", reads: [], writes: [a], execute: () => {} });
      builder.declarePass({ name: "p2", reads: [a], writes: [b], execute: () => {} });
      builder.declarePass({ name: "p3", reads: [b], writes: [output], execute: () => {} });
    });

    const a = graph.textures.find((t) => t.debugName === "nearestTex")!;
    const b = graph.textures.find((t) => t.debugName === "linearTex")!;
    expect(a.aliasSlot).not.toBe(b.aliasSlot);
  });

  test("rejects invalid or out-of-range texture handles with pass context", () => {
    expect(() =>
      buildRenderGraph((builder, output) => {
        builder.declarePass({
          name: "badReadPass",
          reads: [99 as never],
          writes: [output],
          execute: () => {},
        });
      }),
    ).toThrow(/badReadPass.*99|99.*badReadPass/);

    expect(() =>
      buildRenderGraph((builder) => {
        builder.declarePass({
          name: "badWritePass",
          reads: [],
          writes: [-1 as never],
          execute: () => {},
        });
      }),
    ).toThrow(/badWritePass.*-1|-1.*badWritePass/);
  });

  test("rejects reading a transient texture that is never written by any prior pass", () => {
    expect(() =>
      buildRenderGraph((builder, output) => {
        const ghost = builder.createTexture("ghostTex", {
          width: 128,
          height: 128,
          resolution: 1,
          format: "rgba8unorm",
        });
        builder.declarePass({
          name: "presentGhost",
          reads: [ghost],
          writes: [output],
          execute: () => {},
        });
      }),
    ).toThrow(/ghostTex.*presentGhost|presentGhost.*ghostTex/);
  });

  test("rejects cyclic transient texture dependencies among live passes", () => {
    expect(() =>
      buildRenderGraph((builder, output) => {
        const texA = builder.createTexture("cycleA", {
          width: 128,
          height: 128,
          resolution: 1,
          format: "rgba8unorm",
        });
        const texB = builder.createTexture("cycleB", {
          width: 128,
          height: 128,
          resolution: 1,
          format: "rgba8unorm",
        });
        builder.declarePass({
          name: "passA",
          reads: [texB],
          writes: [texA],
          execute: () => {},
        });
        builder.declarePass({
          name: "passB",
          reads: [texA],
          writes: [texB],
          execute: () => {},
        });
        builder.declarePass({
          name: "present",
          reads: [texA],
          writes: [output],
          execute: () => {},
        });
      }),
    ).toThrow(/cycle/);
  });
});

describe("Render feature registry & qualityRenderProfile", () => {
  test("medium 3D keeps highlights until exposure on half-float devices", () => {
    expect(qualityRenderProfile("medium", true, "3d")).toMatchObject({
      hdrFormat: "rgba16float",
      linearHdr: true,
    });
    expect(qualityRenderProfile("medium", false, "3d")).toEqual(
      qualityRenderProfile("medium", false),
    );
  });

  test("Render contract registers and removes RenderFeatures cleanly", () => {
    const app = buildTestApp(createApp({ maxEntities: 8 }).use(headlessRender()));
    const render = app.get(Render);
    const feature: RenderFeature = {
      id: "test-overlay",
      hook: "afterPost",
      isActive: () => true,
      record: () => {},
    };
    const remove = render.addFeature(feature);
    expect(render.removeFeature("test-overlay")).toBe(true);
    expect(render.removeFeature("test-overlay")).toBe(false);
    // Calling the returned disposer again is idempotent.
    remove();
    expect(render.removeFeature("test-overlay")).toBe(false);
  });

  test("qualityRenderProfile enforces LDR + dither on Tier 0, optional halfFloat on Tier 1, and linear HDR on Tier 2", () => {
    expect(qualityRenderProfile("low", true)).toEqual({
      hdrFormat: "rgba8unorm",
      bloomFormat: "rgba8unorm",
      lightFormat: "rgba8unorm",
      linearHdr: false,
      dither: true,
    });
    expect(qualityRenderProfile("medium", true)).toEqual({
      hdrFormat: "rgba8unorm",
      bloomFormat: "rgba16float",
      lightFormat: "rgba16float",
      linearHdr: false,
      dither: false,
    });
    expect(qualityRenderProfile("medium", false)).toEqual({
      hdrFormat: "rgba8unorm",
      bloomFormat: "rgba8unorm",
      lightFormat: "rgba8unorm",
      linearHdr: false,
      dither: true,
    });
    expect(qualityRenderProfile("high", true)).toEqual({
      hdrFormat: "rgba16float",
      bloomFormat: "rgba16float",
      lightFormat: "rgba16float",
      linearHdr: true,
      dither: false,
    });
    expect(qualityRenderProfile("high", false)).toEqual({
      hdrFormat: "rgba8unorm",
      bloomFormat: "rgba8unorm",
      lightFormat: "rgba8unorm",
      linearHdr: false,
      dither: true,
    });
  });
});
