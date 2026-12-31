import type { AstcImage } from "@takten/assets";
import { Texture } from "pixi.js";
import {
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  CompressedTexture,
  RepeatWrapping,
  ClampToEdgeWrapping,
  type Material,
} from "three";
import { astcSource } from "../src/astc";
import type { SpatialDevice } from "../src/three/device";
import { deblocking, installMapGL } from "../src/three/deblock";
import { textureStorage } from "../src/three/modelTextures";
import { check } from "./report";

function checker(block: number): AstcImage {
  const levels: AstcImage["levels"] = [];
  let width = 312,
    height = 216;
  for (;;) {
    const cols = Math.ceil(width / block),
      rows = Math.ceil(height / block);
    const data = new Uint8Array(cols * rows * 16);
    for (let i = 0; i < cols * rows; i++) {
      const color = ((i % cols) + Math.floor(i / cols)) % 2 ? 224 : 40;
      // LDR void-extent block, the constant-color form emitted by astcenc.
      data.set(
        [
          252,
          253,
          255,
          255,
          255,
          255,
          255,
          255,
          color,
          color,
          color,
          color,
          color,
          color,
          255,
          255,
        ],
        i * 16,
      );
    }
    levels.push({ width, height, data });
    if (width === 1 && height === 1) break;
    width = Math.max(1, width >> 1);
    height = Math.max(1, height >> 1);
  }
  return {
    width: 312,
    height: 216,
    blockWidth: block,
    blockHeight: block,
    transfer: "srgb",
    levels,
  };
}

export function checkDeblocking(
  device: SpatialDevice,
  read: (image: Texture) => (x: number, y: number) => number[],
) {
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 3;
  const scene = new Scene(),
    key = {};
  const geometry = new PlaneGeometry(2, 2);
  device.beginFrame(0, "high");
  for (const block of [8, 12]) {
    const chain = checker(block);
    const { source } = astcSource(chain, "checker", "linear");
    const image = new Texture({ source });
    const before = device.textureCosts!();
    const bytes = chain.levels.reduce((n, m) => n + m.data.length, 0);
    if (block === 8) {
      const panorama = device.sample(image, "sky");
      const surface = device.sample(image, "color");
      const maps = device.reflectionProbe!(panorama);
      const metal = new Mesh(
        new PlaneGeometry(1, 1),
        new MeshStandardMaterial({ metalness: 1, roughness: 0.05 }),
      );
      scene.add(metal);
      scene.background = panorama;
      scene.environment = device.sample(image, "environment");
      // The camera faces the dark block at (78, 108). Aim the +Z reflection at
      // the middle of the adjacent bright block (228, 108) instead of (234, 108).
      scene.environmentRotation.y = (-6 * 2 * Math.PI) / chain.width;
      const frame = read(
        device.draw(scene, camera, key, 64, 64, {
          clearColor: 0,
          clearAlpha: 1,
          exposure: 1,
          toneMapping: "linear",
        }),
      );
      const sky = frame(8, 8);
      const highlight = frame(32, 32);
      check(
        "ASTC panoramas reuse native storage and keep the material sampler independent",
        textureStorage(surface) === textureStorage(panorama) &&
          panorama.wrapS === RepeatWrapping &&
          surface.wrapS === ClampToEdgeWrapping &&
          device.textureCosts!().textureBytes - before.textureBytes === bytes &&
          maps.cube === scene.environment &&
          Math.abs(sky[0]! - 40) < 4 &&
          highlight[0]! > 140,
        { sky, highlight, costs: device.textureCosts!() },
      );
      scene.environment = scene.background = null;
      scene.environmentRotation.y = 0;
      metal.removeFromParent();
      metal.material.dispose();
      metal.geometry.dispose();
      const numeric = new Texture({
        source: astcSource({ ...chain, transfer: "data" }, "normal", "linear").source,
      });
      try {
        for (const role of ["sky", "environment"] as const) {
          let failure = "";
          try {
            device.sample(numeric, role);
          } catch (error) {
            failure = String(error);
          }
          check(
            "numeric ASTC rejects the " + role + " role before upload",
            failure.includes("normal") &&
              failure.includes("conflicts with " + role) &&
              device.textureCosts!().textureBytes - before.textureBytes === bytes,
            failure,
          );
        }
      } finally {
        numeric.destroy(true);
      }
    }
    for (const [scale, ratio, angle] of [
      [1, 1, 0],
      [Math.SQRT2, 1, 0],
      [2, 1, 0],
      [4, 1, 0],
      [0.5, 8, 0],
      [0.5, 8, Math.PI / 4],
    ] as const) {
      const map = device.sample(image, "color", {
        uvScaleX: 1,
        uvScaleY: 1,
        uvOffsetX: 0,
        uvOffsetY: 0,
        wrapU: "repeat",
        wrapV: "repeat",
        anisotropy: ratio,
      });
      const owner = textureStorage(map);
      const after = device.textureCosts!();
      check(
        `ASTC ${block}×${block} uploads once with native mip storage`,
        owner instanceof CompressedTexture &&
          after.textureBytes - before.textureBytes === bytes &&
          after.mipBytes - before.mipBytes === bytes - chain.levels[0]!.data.length,
        { bytes, after, before },
      );
      const c = Math.cos(angle),
        s = Math.sin(angle);
      const sizeX = (scale * ratio * 64) / chain.width,
        sizeY = (scale * 64) / chain.height;
      map.matrixAutoUpdate = false;
      map.matrix.set(
        sizeX * c,
        -sizeX * s,
        0.501 - (sizeX * (c - s)) / 2,
        sizeY * s,
        sizeY * c,
        0.503 - (sizeY * (s + c)) / 2,
        0,
        0,
        1,
      );
      const material = new MeshBasicMaterial({ map });
      material.userData.deblock = true;
      if (deblocking(material, "low", 64)) throw new Error("low tier enabled ASTC smoothing");
      const filter = deblocking(material, "high", 64, { mode: "diff" })!;
      const variant = device.viewMaterial
        ? device.viewMaterial(material, { deblock: filter })
        : material.clone();
      if (!device.viewMaterial) installMapGL(variant, filter);
      const plane = new Mesh<PlaneGeometry, Material>(geometry, variant);
      scene.add(plane);
      const draw = () =>
        read(
          device.draw(scene, camera, key, 64, 64, {
            clearColor: 0,
            clearAlpha: 1,
            exposure: 1,
            toneMapping: "linear",
          }),
        );
      const pixel = draw();
      let interior = 0,
        peak = 0,
        active = 0,
        count = 0;
      for (let y = 5; y < 59; y++)
        for (let x = 5; x < 59; x++) {
          const u = (x + 0.5) / 64,
            v = 1 - (y + 0.5) / 64;
          const p = map.matrix.elements;
          const textureU = (p[0]! * u + p[3]! * v + p[6]! + 1) % 1,
            textureV = (p[1]! * u + p[4]! * v + p[7]! + 1) % 1;
          let seam = false;
          const lod = Math.max(0, Math.log2(scale));
          for (let l = Math.floor(lod); l <= Math.ceil(lod); l++) {
            const mip = chain.levels[l]!;
            const edge = (coord: number, dim: number) => {
              const pos = coord * dim,
                grid = Math.round(pos / block) * block;
              return grid > 0 && grid < dim && Math.abs(pos - grid) < 1.01;
            };
            seam ||= edge(textureU, mip.width) || edge(textureV, mip.height);
          }
          const value = pixel(x, y)[0]!;
          if (seam) {
            count++;
            peak = Math.max(peak, value);
            if (value > 5) active++;
          } else interior = Math.max(interior, value);
        }
      check(
        `ASTC ${block}×${block} at scale ${scale} ratio ${ratio} yaw ${angle} isolates mip seams`,
        interior <= 2 && peak > 60 && active > count * 0.25,
        { interior, peak, active, count, anisotropy: map.anisotropy },
      );
      if (scale === 1) {
        filter.inspection.set(32, -1, 0, 0);
        const split = draw();
        filter.inspection.x = 0;
        const on = draw();
        plane.material = material;
        const off = draw();
        let delta = 0,
          error = 0;
        for (let x = 5; x < 59; x++) {
          delta = Math.max(delta, Math.abs(off(x, 31)[0]! - on(x, 31)[0]!));
          error = Math.max(error, Math.abs(split(x, 31)[0]! - (x < 32 ? off : on)(x, 31)[0]!));
        }
        check("split matches independent original and filtered reads", error <= 2 && delta > 8, {
          error,
          delta,
        });
      }
      scene.remove(plane);
      plane.dispose();
      variant.dispose();
      material.dispose();
    }
    image.destroy(true);
    check(
      "last ASTC reader retires the native allocation",
      device.textureCosts!().textureBytes === before.textureBytes &&
        device.textureCosts!().environmentBytes === before.environmentBytes,
      device.textureCosts!(),
    );
  }
  const empty = new Scene();
  for (const alpha of [0, 0.2, 0.5, 1]) {
    const rgba = read(
      device.draw(empty, camera, key, 64, 64, {
        clearColor: 0xffffff,
        clearAlpha: alpha,
        exposure: 1,
        toneMapping: "linear",
      }),
    );
    const expected = Math.round(alpha * 255);
    let peak = 0;
    for (let y = 5; y < 60; y++)
      for (let x = 5; x < 60; x++) {
        const red = rgba(x, y)[0]!;
        peak = Math.max(peak, red);
      }
    check(
      "premultiplied dither stays inside coverage " + alpha,
      peak <= expected + 1 && peak >= expected - 1,
      peak,
    );
  }
  empty.dispose();
  device.release(key);
  geometry.dispose();
}
