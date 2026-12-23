import type { Affine3D } from "@takten/math";

export type MotionVector = [number, number, number];
export type MotionRotation = [number, number, number, number];
export type MotionTransform = {
  translation: MotionVector;
  rotation: MotionRotation;
  scale: MotionVector;
  weights?: number[];
};
export type MotionJoint = {
  label?: string;
  parent?: string;
  /** Absolute rest pivot in grid coordinates, and orientation in model space. */
  pivot: MotionVector;
  rotation?: MotionRotation;
};
export type VoxelMotionRig = {
  kind: "skeleton" | "parts";
  joints: Record<string, MotionJoint>;
  /** Geometric part ID to joint or rigid transform ID. */
  bindings: Record<string, string>;
};
export type MotionGrid = { pivot: readonly number[]; cellSize: number };
export type MotionTarget = {
  index: number;
  label: string;
  externalId?: string;
  parent?: string;
  scenes: string[];
  role: "joint" | "node" | "mesh";
  restLocal: MotionTransform;
  skins: { skin: number; slot: number; inverseBind: number[] }[];
};
export type ImportedMotionRig = {
  kind: "imported";
  digest: string;
  /** Published selectors reserved by the source GLB, including unnamed animations' aliases. */
  supplied?: string[];
  targets: Record<string, MotionTarget>;
};
export type MotionRig = ImportedMotionRig | VoxelMotionRig;
export type MotionSocket = {
  label?: string;
  target: string;
  translation: MotionVector;
  rotation?: MotionRotation;
};
export type MotionKey = {
  time: number;
  value: number[];
  inTangent?: number[];
  outTangent?: number[];
};
export type MotionPath = "translation" | "rotation" | "scale" | "weights";
export type MotionInterpolation = "LINEAR" | "STEP" | "CUBICSPLINE";
export type MotionTrack = {
  target: string;
  path: MotionPath;
  interpolation: MotionInterpolation;
  keys: MotionKey[];
  locked?: boolean;
};
export type MotionClip = {
  name: string;
  scene: string;
  duration: number;
  tracks: MotionTrack[];
  source?: { selector: string; digest: string };
};
export type MotionDocument = {
  version: 1;
  model: string;
  rig: MotionRig;
  clips: Record<string, MotionClip>;
  sockets: Record<string, MotionSocket>;
};
export type MotionInspection = {
  model: string;
  digest: string;
  scenes: string[];
  defaultScene: string;
  rig: ImportedMotionRig;
  targets: Record<string, MotionTarget>;
  /** Supplied takes keyed by their published selector, including generated aliases. */
  clips: Record<string, MotionClip>;
};
export type MotionPose = {
  local: Record<string, MotionTransform>;
  world: Record<string, Affine3D>;
  sockets: Record<string, Affine3D>;
};
