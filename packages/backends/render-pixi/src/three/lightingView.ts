import type { Environment3D, LightProbeView3D } from "@takten/graphics3d";
import type { ReadonlyCursor } from "@takten/ecs";
import type { QualityTier, SpatialLightingCapture } from "@takten/render";
import type {
  DirectionalLight,
  OrthographicCamera,
  PerspectiveCamera,
  PointLight,
  Scene,
  SpotLight,
} from "three";
import type { DiagnosticSession } from "../diagnostics";
import type { ShadowCache } from "./casterCache";

export interface LightingView {
  readonly sun?: DirectionalLight;
  readonly areaLights?: number;
  readonly mode: ReadonlyCursor<typeof Environment3D.schema>["localLights"];
  /** Shared shader layout for all cameras. Each view still admits lights using its own mode. */
  readonly expanded?: boolean;
  readonly quality: QualityTier;
  readonly camera: PerspectiveCamera | OrthographicCamera;
  readonly admitted?: readonly (PointLight | SpotLight)[];
  readonly probes: LightProbeView3D;
  readonly indoor?: Float32Array;
  readonly shadows?: ShadowCache;
  diagnostic?: SpatialLightingCapture;
  session?: DiagnosticSession;
}

// Staging, display and inspector replays can share materials, but never the active light table.
const views = new WeakMap<Scene, LightingView>();

export function setLightingView(scene: Scene, view?: LightingView) {
  if (view) views.set(scene, view);
  else views.delete(scene);
}

export function lightingView(scene: Scene) {
  return views.get(scene);
}
