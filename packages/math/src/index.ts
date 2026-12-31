export * from "./detMath";
export * from "./waves";
export {
  editHeightfield,
  heightfieldAt,
  heightfieldChangeBounds,
  heightfieldMesh,
  heightfieldPeak,
  heightfieldRayDistance,
  heightfieldWorldY,
  updateHeightfieldMesh,
  type Heightfield3D,
  type HeightfieldBuffers,
} from "./heightfield";
export * from "./locomotion";
export { createRng } from "./rng";
export * as v2 from "./vec2";
export type { Vec2 } from "./vec2";
export * as mat2d from "./mat2d";
export type { Mat2d } from "./mat2d";
export * as affine3D from "./affine3d";
export type { Affine3D, Pose3D, Quaternion, Vec3 } from "./affine3d";
export { hashString, xxHash32Words } from "./hash";
export { rectContains, type Rect } from "./rect";
export { gridOutlines } from "./gridOutline";
export { closestOnSegment } from "./segment";
export { rayCapsuleDistance3D } from "./rayCapsule";
export { angleDelta, wrapAngle } from "./angle";
export { cubicBezier, solveCubicBezier } from "./bezier";
export { decomposeTRS, type Trs } from "./trs";
export { polygonArea, segmentsCross, triangulate } from "./triangulate";
export { colorText, multiplyColors, parseColor, WHITE } from "./color";
export {
  bakeCurve2d,
  closestDistanceOnCurve2d,
  locateOnCurve2d,
  sampleCurve2d,
  type Curve2d,
  type CurvePoint,
  type CurveSample,
} from "./curve2d";
