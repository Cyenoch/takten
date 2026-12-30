export type { MeshDef, OutlineDef } from "./assets";
export { buildLine, buildPolygon, meshInputs } from "./build";
export {
  drawFields,
  InstancedMesh2D,
  Line2D,
  LineCap,
  LineJoint,
  LineTexture,
  MAX_INLINE_POINTS,
  Mesh2D,
  Polygon2D,
  Primitive2D,
  PrimitiveKind,
} from "./components";
export { INSTANCE_STRIDE, Instances } from "./instances";
export { lineMesh, strokeOutline, type LineShape } from "./lineMesh";
export {
  Shapes,
  shapesPlugin,
  type ShapeGeometry,
  type ShapeRegistration,
  type ShapesApi,
  type ShapesPluginOptions,
} from "./plugin";
export {
  ellipsePoints,
  polygonMesh,
  primitiveMesh,
  roundedRectPoints,
  type Outline,
  type PrimitiveShape,
  type TexturePlacement,
} from "./polygonMesh";
