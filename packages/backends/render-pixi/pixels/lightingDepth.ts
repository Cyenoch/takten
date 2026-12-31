import { LightProbeView3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { SpatialLightingCapture, view3D } from "@takten/render";
import {
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  PointLight,
  RectAreaLight,
  Scene,
  SpotLight,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { RectAreaLightNode } from "three/webgpu";
import { prepareAreaLights } from "../src/three/areaLights";
import { Atmosphere } from "../src/three/atmosphere";
import { setLightingView } from "../src/three/lightingView";
import { LocalLightBuffers } from "../src/three/localLightsGL";
import { SpatialRendererGPU } from "../src/three/rendererGPU";
import { check } from "./report";
import { BACKEND } from "./scene";
import { compareLighting } from "./spatialLighting";

// Request standard depth explicitly even on devices where the game chooses reversed depth.
// Give each of the 256 lights one disjoint pool, including the final bit of each word.
async function drawPools(reversedDepthBuffer: boolean, device?: GPUDevice) {
  const width = 128;
  const renderer = device
    ? new SpatialRendererGPU({ device, reversedDepthBuffer })
    : new WebGLRenderer({ reversedDepthBuffer });
  const target = new WebGLRenderTarget(width, width);
  const camera = new PerspectiveCamera(90, 1, 0.125, 32);
  const wall = new Mesh(new PlaneGeometry(8, 8), new MeshStandardMaterial());
  wall.position.z = -4;
  const view = view3D({
    pose: affine3D.identity(),
    projection: { kind: "perspective", fovY: Math.PI / 2, near: camera.near, far: camera.far },
    viewport: { x: 0, y: 0, width, height: width },
    clearColor: 0,
  });
  const scene = new Scene();
  const atmosphere = renderer instanceof WebGLRenderer ? new Atmosphere(new Map()) : undefined;
  const panel = new RectAreaLight(0x0000ff, 1, 4, 1);
  panel.position.z = -2;
  const probes = new LightProbeView3D();
  const lights = Array.from({ length: 256 }, (_, i) => {
    const x = ((i % 16) - 7.5) * 0.5;
    const y = (Math.floor(i / 16) - 7.5) * 0.5;
    const lamp = i % 2 ? new SpotLight(0x00ff00, 0.04, 0.27) : new PointLight(0xff0000, 0.04, 0.27);
    lamp.position.set(x, y, -3.85);
    if (lamp instanceof SpotLight) lamp.target.position.set(x, y, -4);
    return lamp;
  });
  scene.add(wall, ...lights);
  const draw = async (mode: "direct" | "clustered") => {
    const diagnostic = new SpatialLightingCapture(view, undefined, width, width, {});
    setLightingView(scene, { camera, mode, diagnostic, probes, quality: "high" });
    atmosphere?.bind(scene, view, undefined, 0, true);
    const table = Atmosphere.localLights(scene);
    table?.bind(camera);
    try {
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      const pixels = new Uint8ClampedArray(width * width * 4);
      if (renderer instanceof WebGLRenderer)
        renderer.readRenderTargetPixels(target, 0, 0, width, width, new Uint8Array(pixels.buffer));
      else pixels.set(await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, width));
      return {
        width,
        rgba: pixels,
        words: diagnostic.report.clusters?.words,
      };
    } finally {
      table?.restore();
    }
  };
  try {
    let ltcBytes = 0;
    let previousTextures = 0;
    if (renderer instanceof SpatialRendererGPU) {
      await renderer.init();
      await draw("direct");
      previousTextures = renderer.info.memory.textures;
      // Only the panel contributes blue. Count the actual device textures as well
      // as the prepared bytes to detect a wrong pair chosen during compilation.
      const filterable = renderer.hasFeature("float32-filterable");
      ltcBytes = prepareAreaLights(renderer, filterable, RectAreaLightNode.setLTC).bytes;
      scene.add(panel);
    }
    const reference = await draw("direct");
    const result = await draw("clustered");
    const filterable = device?.features.has("float32-filterable");
    const mode =
      (reversedDepthBuffer ? "reversed" : "standard") +
      (device ? (filterable ? " float32 LTC" : " half-float LTC") : "");
    let lit = 0;
    for (let i = 0; i < lights.length; i++) {
      const pixel = 8 * (i % 16) + 4 + width * (8 * Math.floor(i / 16) + 4);
      if (result.rgba[pixel * 4 + (i % 2)]! > 40) lit++;
    }
    const gl = renderer instanceof WebGLRenderer ? renderer.getContext() : undefined;
    if (device) {
      const blue = result.rgba[4 * ((width / 2) * width + width / 2) + 2]!;
      const allocated = renderer.info.memory.textures - previousTextures;
      check(
        mode + " uses exactly one pair of device textures",
        ltcBytes === (filterable ? 131072 : 65536) && allocated === 2 && blue > 25,
        { ltcBytes, allocated, blue },
      );
    }
    check(
      mode + " depth lights every pool, including the four corners",
      camera.reversedDepth === reversedDepthBuffer &&
        lit === 256 &&
        result.words === 8 &&
        (!gl || gl.getError() === gl.NO_ERROR),
      { lit, words: result.words },
    );
    compareLighting(
      mode + " depth agrees with direct traversal across the viewport",
      result,
      reference,
    );
    return { ...result, canReverse: !gl || !!gl.getExtension("EXT_clip_control") };
  } finally {
    atmosphere?.clear(scene);
    if (renderer instanceof WebGLRenderer) LocalLightBuffers.for(renderer).dispose();
    wall.material.dispose();
    wall.geometry.dispose();
    for (const light of lights) light.dispose();
    panel.dispose();
    scene.dispose();
    camera.dispose();
    target.dispose();
    await renderer.dispose();
  }
}

async function hardwareAdapter() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter || adapter.info.isFallbackAdapter)
    throw new Error("Expected a hardware WebGPU adapter");
  return adapter;
}

export async function lightingDepth() {
  const adapter = BACKEND === "webgpu" ? await hardwareAdapter() : undefined;
  const device = await adapter?.requestDevice({ requiredFeatures: [] });
  try {
    const standard = await drawPools(false, device);
    // Alternate capabilities in one page so neither creation order can mask stale bindings.
    if (adapter?.features.has("float32-filterable")) {
      const other = await hardwareAdapter();
      const full = await other.requestDevice({ requiredFeatures: ["float32-filterable"] });
      try {
        compareLighting(
          "changing LTC precision preserves the light field",
          await drawPools(false, full),
          standard,
        );
      } finally {
        full.destroy();
      }
    }
    if (standard.canReverse)
      compareLighting(
        "standard and reversed depth agree on all 256 pools",
        await drawPools(true, device),
        standard,
      );
    if (device) await (await import("./shadowAtlas")).checkCoreShadow(device);
  } finally {
    device?.destroy();
  }
}
