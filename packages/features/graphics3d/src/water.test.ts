import { expect, test } from "bun:test";
import { authoring as camera } from "@takten/camera/authoring";
import { buildScene, ComponentRegistry, parseDocument, serializeDocument } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { authoring } from "./authoring";
import { waterWaves3D } from "./waves";

const registry = new ComponentRegistry({ names: { layer: ["pool", "actors"] } }).use(
  transform,
  camera,
  authoring,
);

function scene(surface: object, contact = {}, kind = "plane") {
  const file = "pool.scene";
  const entities = {
    lake: { domain: "presentation", Transform3D: {}, Primitive3D: { kind }, ...surface },
    boat: { domain: "presentation", Transform3D: {}, WaterDisturber3D: contact },
  };
  const original = parseDocument(JSON.stringify({ entities }), file, registry);
  const document = parseDocument(serializeDocument(original, file, registry), file, registry);
  return buildScene(file, { registry, documents: new Map([[file, document]]) }).presentation!
    .entities;
}

test("a pool can reflect selected layers and accept actors on a named layer", () => {
  const pool = scene(
    {
      PlanarReflection3D: { layerMask: "actors", priority: 3 },
      Water3D: { deepColor: "#145678", normalMap: "waves.png", ripples: true },
    },
    { radius: 0.5, layer: "actors" },
  );
  expect(pool.find((row) => row.id === "lake")!.components).toMatchObject({
    PlanarReflection3D: {
      resolutionScale: 0.5,
      layerMask: { names: "layer", value: "actors" },
      priority: 3,
    },
    Water3D: {
      deepColor: 0x145678,
      normalMap: { asset: "texture", path: "waves.png" },
      ripples: true,
    },
  });
  expect(pool.find((row) => row.id === "boat")!.components.WaterDisturber3D).toMatchObject({
    radius: 0.5,
    layer: { names: "layer", value: "actors" },
  });
  expect(() => scene({ PlanarReflection3D: { resolutionScale: 0.1 } })).toThrow(/resolutionScale/);
  expect(() => scene({ Water3D: { wavelength: 0 } })).toThrow(/wavelength/);
  expect(() => scene({ Water3D: {} }, {}, "sphere")).toThrow(/lake.*Water3D.*plane/);
  expect(() => scene({}, { radius: 0 })).toThrow(/radius/);
});

test("the rendered spectrum and a buoyancy query share the same authored limits", () => {
  const sea = {
    octaves: 4,
    direction: 0.7,
    amplitude: 0.12,
    wavelength: 4,
    speed: 2,
    steepness: 1,
  };
  const bands = waterWaves3D(sea);
  expect(bands).toHaveLength(4);
  expect(bands.map((band) => band.amplitude)).toEqual([0.12, 0.06, 0.03, 0.015].map(Math.fround));
  const total = bands.reduce((sum, wave) => sum + wave.orbit * (wave.kx ** 2 + wave.kz ** 2), 0);
  expect(total).toBeCloseTo(0.9, 6);
  expect(waterWaves3D({ ...sea, octaves: 0 })).toEqual([]);
  expect(waterWaves3D({ ...sea, amplitude: 0 })).toEqual([]);
  expect(() => waterWaves3D({ ...sea, octaves: 5 })).toThrow(/Water3D.octaves/);
  expect(() => waterWaves3D({ ...sea, wavelength: 0 })).toThrow(/Water3D.wavelength/);
  expect(() => waterWaves3D({ ...sea, speed: Infinity })).toThrow(/Water3D.speed/);
});
