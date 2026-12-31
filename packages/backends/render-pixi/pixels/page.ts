import { ANIMATION_SUITES } from "./animationChecks";
import { ASTC_SUITES } from "./astcChecks";
import { BACKEND_SUITES } from "./backendChecks";
import { perf, SUITES } from "./checks";
import { DEBUG_SUITES } from "./debugChecks";
import { DEVICE_SUITES } from "./deviceChecks";
import { EFFECT_SUITES } from "./effectChecks";
import { fields } from "./fields";
import { volumes } from "./volumes";
import { GROUP_SUITES } from "./groupChecks";
import { NORMAL_SUITES, normalCost } from "./normalChecks";
import { askingForParts, crowd, ORDER_SUITES } from "./orderChecks";
import { PARTICLE_SUITES } from "./particleChecks";
import { particleCompute } from "./particleCompute";
import { PIXEL_CAMERA_SUITES, pixelCameraCost } from "./pixelCameraChecks";
import { PROCGEN_SUITES } from "./procgenChecks";
import { RELEASE_SUITES } from "./releaseChecks";
import { check, results, shots } from "./report";
import type { ParityReport } from "./spatialParity";
import {
  spatialBlends,
  spatialLayers,
  spatialLenses,
  spatialMaterialError,
  spatialSrgba,
} from "./spatialLenses";
import { spatialAA } from "./spatialAA";
import { spatialContact } from "./spatialContact";
import { programMaterials, spatialParticles } from "./spatialParticles";
import { shading } from "./spatialShading";
import { SPATIAL_SCENE_SUITES } from "./spatialSceneChecks";
import { SPATIAL_PICK_SUITES } from "./spatialPickChecks";
import { SPATIAL_MODEL_PICK_SUITES } from "./spatialModelPickChecks";
import { spatialDepth } from "./spatialDepth";
import { SPATIAL_COMPOSITION_SUITES } from "./spatialCompositionChecks";
import { STATS_SUITES } from "./statsChecks";
import { UI_SUITES } from "./uiChecks";
import { batching, coverageCost, firstUses, gpuWork, WORK_SUITES } from "./workChecks";

/** What the page sends to the runner. */
export interface Report {
  readonly checks: typeof results;
  readonly errors: string[];
  readonly shots: typeof shots;
  readonly parity?: ParityReport;
  readonly perf?: Record<string, unknown>;
}

declare const TEST_ENCOUNTER: boolean;

/** What `--perf` measures, also filtered by the name of the group. */
const PERF: Record<string, () => Promise<unknown>> = {
  "perf-lights": perf,
  "perf-crowd": crowd,
  "perf-parts": askingForParts,
  "perf-pixel-camera": pixelCameraCost,
  "perf-normals": normalCost,
  "perf-coverage": coverageCost,
  "perf-work": gpuWork,
  "perf-batching": batching,
  "perf-first-use": firstUses,
  "spatial-perf-vfx": async () => (await import("./vfxPerf")).measureEffects(),
  "spatial-perf-repetitions": async () =>
    (await import("./spatialFrameCosts")).measureRepetitions(),
  "spatial-perf-stream": async () => (await import("./spatialStreamTrials")).streamTrials(),
  "spatial-perf-frames": async () => (await import("./spatialFrameCosts")).measureFrames(),
  "spatial-perf-lighting": async () => (await import("./lightingPerf")).measureLighting(),
  ...(TEST_ENCOUNTER && {
    "spatial-perf-encounter": async () => (await import("./encounterPerf")).measureEncounter(),
  }),
};

const errors: string[] = [];
const windowErrors: ErrorEvent[] = [];
// WebKit leaves the message out of the stack.
const text = (e: unknown) => (e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e));
window.addEventListener("error", (e) => windowErrors.push(e));
window.addEventListener("unhandledrejection", (e) => errors.push(text(e.reason)));
// Pixi and the engine report broken shaders and textures here, and a check can still pass by accident.
for (const level of ["warn", "error"] as const) {
  const { [level]: print } = console;
  console[level] = (...args: unknown[]) => {
    errors.push(`${level}: ${args.map(text).join(" ")}`);
    print.apply(console, args);
  };
}

const params = new URLSearchParams(location.search);
const only = params.get("only") ?? "";
let parity: ParityReport | undefined;
const ALL_SUITES: Record<string, () => Promise<unknown>> = {
  ...SUITES,
  ...ASTC_SUITES,
  ...STATS_SUITES,
  ...DEVICE_SUITES,
  "spatial-batching-skin": async () => (await import("./spatialBatching")).skinnedCrowd(),
  "spatial-batching-floats": async () => (await import("./spatialSkinFloats")).skinFloats(),
  "spatial-batching-vat": async () => (await import("./spatialBatching")).vertexCrowd(),
  "spatial-batching-skin-overflow": async () => (await import("./spatialBatching")).skinOverflow(),
  "spatial-batching-static": async () => (await import("./spatialBatching")).staticGeometry(),
  "spatial-batching-static-overflow": async () =>
    (await import("./spatialBatching")).staticOverflow(),
  "spatial-shading": shading,
  "spatial-pbr": async () => (await import("./spatialPbr")).spatialPbr(),
  "spatial-environment": async () => (await import("./spatialEnvironment")).environmentImages(),
  "spatial-atmosphere": async () => (await import("./spatialEnvironment")).physicalSky(),
  "spatial-reflection-probes": async () =>
    (await import("./spatialEnvironment")).reflectionProbes(),
  ...SPATIAL_SCENE_SUITES,
  "spatial-aa": spatialAA,
  "spatial-optics": async () => (await import("./spatialOptics")).spatialOptics(),
  "spatial-radiance": async () => (await import("./radiance")).radiance(),
  "spatial-volume-texture": async () => (await import("./volumeTexture")).volumeTexture(),
  "spatial-parity": async () => {
    parity = await (await import("./spatialParityChecks")).spatialParity();
  },
  "spatial-contact": spatialContact,
  "spatial-ssil": async () => (await import("./spatialIndirect")).spatialIndirect(),
  "spatial-scattering": async () => (await import("./spatialScattering")).spatialScattering(),
  "spatial-stylized-stencil": async () => (await import("./spatialStylized")).spatialStencil(),
  "spatial-stylized-stencil-msaa": async () =>
    (await import("./spatialStylized")).spatialStencil(true),
  "spatial-stylized-ink": async () => (await import("./spatialStylized")).spatialInk(),
  "spatial-stylized-toon": async () => (await import("./spatialStylized")).spatialToon(),
  "spatial-stylized-weather": async () => (await import("./spatialStylized")).spatialWeather(),
  "spatial-stylized-layers": async () =>
    (await import("./spatialStylized")).spatialStylizedLayers(),
  "spatial-outlines": async () => (await import("./spatialOutlines")).checkOutlines(),
  "spatial-lighting-room": async () => (await import("./spatialLighting")).lightingRoom(),
  "spatial-lighting-casters": async () => (await import("./lightingCasters")).lightingCasters(),
  "spatial-lighting-mask": async () => (await import("./lightingMask")).lightingMask(),
  "spatial-lighting-skin": async () => (await import("./spatialLighting")).lightingSkin(),
  "spatial-lighting-clusters": async () => (await import("./lightingClusters")).lightingClusters(),
  "spatial-lighting-area": async () => (await import("./lightingArea")).lightingArea(),
  "spatial-lighting-views": async () => (await import("./lightingClusters")).lightingViews(),
  "spatial-lighting-probes": async () => (await import("./lightingProbes")).lightingProbes(),
  "spatial-hiz": async () => (await import("./spatialHiz")).spatialHiz(),
  "spatial-occlusion": async () => (await import("./spatialOcclusion")).spatialOcclusion(),
  "spatial-reflections": async () => (await import("./spatialReflections")).spatialReflections(),
  "spatial-planar": async () => (await import("./spatialPlanar")).spatialPlanar(),
  "spatial-water": async () => (await import("./spatialWater")).spatialWater(),
  "spatial-ripples": async () => (await import("./spatialRipples")).spatialRipples(),
  "spatial-lenses": spatialLenses,
  "spatial-shores": async () => (await import("./spatialShores")).spatialShores(),
  "spatial-landscape": async () => (await import("./spatialLandscape")).spatialLandscape(),
  "spatial-streaming": async () => (await import("./spatialStreaming")).spatialStreaming(),
  "spatial-ground": async () => (await import("./spatialGround")).spatialGround(),
  "spatial-relief": async () => (await import("./spatialRelief")).spatialRelief(),
  "spatial-layers": spatialLayers,
  "spatial-srgba": spatialSrgba,
  "spatial-blends": spatialBlends,
  "spatial-transparency": async () => (await import("./spatialTransparency")).spatialTransparency(),
  "spatial-material-error": spatialMaterialError,
  "spatial-particles": spatialParticles,
  "spatial-debug": async () => (await import("./spatialDebug")).spatialDebug(),
  "spatial-depth": spatialDepth,
  "program-materials": programMaterials,
  ...SPATIAL_PICK_SUITES,
  ...SPATIAL_MODEL_PICK_SUITES,
  ...SPATIAL_COMPOSITION_SUITES,
  ...ORDER_SUITES,
  ...NORMAL_SUITES,
  ...GROUP_SUITES,
  ...EFFECT_SUITES,
  fields,
  volumes,
  ...PROCGEN_SUITES,
  ...PARTICLE_SUITES,
  "spatial-particle-compute": particleCompute,
  ...ANIMATION_SUITES,
  ...DEBUG_SUITES,
  ...RELEASE_SUITES,
  ...PIXEL_CAMERA_SUITES,
  ...UI_SUITES,
  ...WORK_SUITES,
};
const suites = params.has("compare") ? BACKEND_SUITES : ALL_SUITES;
for (const [name, run] of Object.entries(suites)) {
  if (!name.includes(only)) continue;
  await fetch("/running", { method: "POST", body: name });
  try {
    await run();
  } catch (e) {
    check(`${name} threw`, false, text(e));
  }
}
const perfOf = async () => {
  const measured: Record<string, unknown> = {};
  for (const [name, measure] of Object.entries(PERF)) {
    if (!name.includes(only)) continue;
    await fetch("/running", { method: "POST", body: `measuring ${name}` });
    // The report has to be sent, or the runner waits for it.
    measured[name] = await measure().catch((e: unknown) => void errors.push(text(e)));
  }
  return measured;
};
const report: Report = {
  parity,
  checks: results,
  errors,
  shots,
  ...(params.has("perf") && { perf: await perfOf() }),
};
// Chrome can invoke this page's listener before a check cancels its expected device error.
for (const event of windowErrors)
  if (!event.defaultPrevented) errors.push(text(event.error ?? event.message));
await fetch("/report", { method: "POST", body: JSON.stringify(report) });
