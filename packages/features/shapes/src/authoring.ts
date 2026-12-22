import { readerKind } from "@takten/commands";
import { TextureWrap } from "@takten/render";
import { defineBuiltinAuthoring, definePreset, migrateListCounts } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { readMesh, readOutline } from "./assets";
import {
  Line2D,
  LineCap,
  LineJoint,
  LineTexture,
  MAX_INLINE_POINTS,
  Mesh2D,
  Polygon2D,
  Primitive2D,
  PrimitiveKind,
} from "./index";

export const outlineKind = readerKind({ suffix: ".shape.json", read: readOutline });
export const meshKind = readerKind({ suffix: ".mesh.json", read: readMesh });

const size = { min: 0, unit: "px" };
const rgba = { color: "alpha" } as const;
const draw = {
  texture: { asset: "texture", inSteps: false },
  tint: { color: true },
  alpha: { min: 0, max: 1, step: 0.01 },
  layer: { names: "layer" },
} as const;
const points = {
  outline: { asset: "shape", inSteps: false, title: { "zh-CN": "轮廓文件", en: "Outline file" } },
  pointCount: {
    max: MAX_INLINE_POINTS,
    countOf: { field: "points", size: 2 },
    title: { "zh-CN": "顶点数" },
  },
  points: { unit: "px", title: { "zh-CN": "顶点" } },
};
const smooth = { title: { "zh-CN": "平滑边缘", en: "Smooth edges" } };
const wrap = {
  title: { "zh-CN": "贴图超出时", en: "Outside the texture" },
  enum: { clamp: TextureWrap.Clamp, repeat: TextureWrap.Repeat, mirror: TextureWrap.Mirror },
};
const cap = {
  enum: { butt: LineCap.Butt, square: LineCap.Square, round: LineCap.Round },
  enumTitles: {
    butt: { "zh-CN": "平头", en: "Flat" },
    square: { "zh-CN": "方头" },
    round: { "zh-CN": "圆头" },
  },
  onlyFor: { field: "closed", values: [false] },
};

export const authoring = defineBuiltinAuthoring({
  // Its instances are filled by code and passed to `Shapes.addInstances`.
  internal: ["InstancedMesh2D"],
  components: [
    [
      Polygon2D,
      {
        version: 2,
        migrations: { 1: migrateListCounts },
        title: { "zh-CN": "多边形" },
        fields: {
          ...draw,
          ...points,
          vertexColors: { title: { "zh-CN": "使用顶点颜色", en: "Use vertex colors" } },
          colors: {
            ...rgba,
            onlyFor: { field: "vertexColors", values: [true] },
            title: { "zh-CN": "顶点颜色", en: "Vertex colors" },
          },
          textureX: { unit: "px", title: { "zh-CN": "贴图偏移 X", en: "Texture offset X" } },
          textureY: { unit: "px", title: { "zh-CN": "贴图偏移 Y", en: "Texture offset Y" } },
          textureRotation: { angle: true, title: { "zh-CN": "贴图旋转" } },
          textureScaleX: { step: 0.1, title: { "zh-CN": "贴图缩放 X" } },
          textureScaleY: { step: 0.1, title: { "zh-CN": "贴图缩放 Y" } },
          wrap,
          invertBorder: {
            ...size,
            advanced: true,
            title: { "zh-CN": "反向填充范围", en: "Fill outside up to" },
          },
          smooth,
        },
      },
    ],
    [
      Line2D,
      {
        version: 2,
        migrations: { 1: migrateListCounts },
        title: { "zh-CN": "线条" },
        fields: {
          ...draw,
          ...points,
          closed: { title: { "zh-CN": "闭合" } },
          width: size,
          widthCurve: { asset: "curve", inSteps: false, title: { "zh-CN": "粗细曲线" } },
          gradient: { asset: "gradient", inSteps: false, title: { "zh-CN": "渐变" } },
          joint: {
            enum: { miter: LineJoint.Miter, bevel: LineJoint.Bevel, round: LineJoint.Round },
            enumTitles: {
              miter: { "zh-CN": "尖角", en: "Pointed" },
              bevel: { "zh-CN": "斜角" },
              round: { "zh-CN": "圆角" },
            },
            title: { "zh-CN": "拐角样式", en: "Corner style" },
          },
          beginCap: { ...cap, title: { "zh-CN": "起点样式", en: "Start cap" } },
          endCap: { ...cap, title: { "zh-CN": "终点样式" } },
          miterLimit: {
            onlyFor: { field: "joint", values: ["miter"] },
            min: 0,
            step: 0.1,
            advanced: true,
            title: { "zh-CN": "尖角长度上限", en: "Miter limit" },
          },
          roundPieces: {
            min: 2,
            advanced: true,
            title: { "zh-CN": "圆角分段数", en: "Pieces of round corners" },
          },
          textureMode: {
            enum: { stretch: LineTexture.Stretch, tile: LineTexture.Tile },
            title: { "zh-CN": "贴图铺法" },
          },
          smooth,
        },
      },
    ],
    [
      Primitive2D,
      {
        title: { "zh-CN": "矩形和椭圆", en: "Rectangle or ellipse" },
        fields: {
          ...draw,
          kind: {
            enum: { rect: PrimitiveKind.Rect, ellipse: PrimitiveKind.Ellipse },
            enumTitles: {
              rect: { "zh-CN": "矩形", en: "Rectangle" },
              ellipse: { "zh-CN": "椭圆" },
            },
            title: { "zh-CN": "形状", en: "Shape" },
          },
          width: size,
          height: size,
          radius: {
            ...size,
            onlyFor: { field: "kind", values: ["rect"] },
            title: { "zh-CN": "圆角半径", en: "Corner radius" },
          },
          fill: { ...rgba, title: { "zh-CN": "填充颜色", en: "Fill color" } },
          stroke: { ...rgba, title: { "zh-CN": "描边颜色", en: "Stroke color" } },
          strokeWidth: { ...size, title: { "zh-CN": "描边粗细" } },
          pieces: {
            min: 8,
            advanced: true,
            title: { "zh-CN": "分段数", en: "Pieces of a full circle" },
          },
          smooth,
        },
      },
    ],
    [
      Mesh2D,
      {
        title: { "zh-CN": "网格" },
        fields: {
          ...draw,
          mesh: { asset: "mesh", inSteps: false, title: { "zh-CN": "网格文件", en: "Mesh file" } },
          wrap,
          smooth,
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "shapes/rectangle",
      title: { "zh-CN": "矩形" },
      category: "shapes",
      components: [
        [Transform2D, {}],
        [Primitive2D, { width: 64, height: 64 }],
      ],
    }),
    definePreset({
      id: "shapes/ellipse",
      title: { "zh-CN": "椭圆" },
      category: "shapes",
      components: [
        [Transform2D, {}],
        [Primitive2D, { kind: "ellipse", width: 64, height: 64 }],
      ],
    }),
    definePreset({
      id: "shapes/polygon",
      title: { "zh-CN": "多边形" },
      category: "shapes",
      components: [
        [Transform2D, {}],
        [Polygon2D, { points: { p0x: 0, p0y: -32, p1x: 32, p1y: 32, p2x: -32, p2y: 32 } }],
      ],
    }),
    definePreset({
      id: "shapes/line",
      title: { "zh-CN": "线条" },
      category: "shapes",
      components: [
        [Transform2D, {}],
        [Line2D, { points: { p0x: -50, p0y: 0, p1x: 50, p1y: 0 } }],
      ],
    }),
    definePreset({
      id: "shapes/mesh",
      title: { "zh-CN": "网格" },
      category: "shapes",
      components: [
        [Transform2D, {}],
        [Mesh2D, {}],
      ],
    }),
  ],
});
