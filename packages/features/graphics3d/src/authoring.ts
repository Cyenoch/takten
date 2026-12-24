import { blendModes } from "@takten/render";
import { Camera3D } from "@takten/camera";
import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { Transform3D } from "@takten/transform";

import {
  Cutaway3D,
  Decal3D,
  SurfaceOverride3D,
  Terrain3D,
  VisibilityRange3D,
  Interior3D,
  Opening3D,
  Fog3D,
  Sky3D,
  Billboard3D,
  Environment3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  Surface3D,
} from "./components";

const texture = { asset: "texture", inSteps: false } as const;
const share = { min: 0, max: 1, step: 0.01 };
const length = { min: 0, unit: "m" };
const layer = { names: "layer" };
const castShadow = { title: { "zh-CN": "投射阴影" }, group: "shadows" };
const drawable = {
  layer,
  castShadow,
  receiveShadow: { title: { "zh-CN": "接收阴影" }, group: "shadows" },
};
const shapes = {
  box: { "zh-CN": "立方体" },
  sphere: { "zh-CN": "球体" },
  plane: { "zh-CN": "平面" },
  cylinder: { "zh-CN": "圆柱体" },
};
const lights = {
  hemisphere: { "zh-CN": "半球光" },
  ambient: { "zh-CN": "环境光" },
  directional: { "zh-CN": "平行光" },
  point: { "zh-CN": "点光源" },
  spot: { "zh-CN": "聚光灯" },
};
const modes = { loop: { "zh-CN": "循环" }, clamp: { "zh-CN": "停在端点", en: "Clamp to ends" } };
const lit = { field: "kind", values: ["standard", "physical"] };
const physical = { field: "kind", values: ["physical"] };
const spot = { field: "kind", values: ["spot"] };
const shadowVolume = {
  ...length,
  group: "shadows",
  onlyFor: { field: "castShadow", values: [true] },
};
const intensity = { min: 0, title: { "zh-CN": "强度" } };

export const authoring = defineBuiltinAuthoring({
  internal: ["ModelClock3D"],
  validateResolved(entities, _registry, report) {
    const visual = (id: string) => {
      const entity = entities.get(id);
      return entity?.presentation ?? entity?.components;
    };
    for (const [id, entity] of entities) {
      const components = entity.presentation ?? entity.components;
      const range = components.VisibilityRange3D;
      if (range) {
        if (range.far && Number(range.far) <= Number(range.near ?? 0))
          report(id, "VisibilityRange3D", "far", "far must exceed near or be zero");
        if (range.zone && !visual(String(range.zone))?.Interior3D)
          report(id, "VisibilityRange3D", "zone", "expected an Interior3D part");
        if (range.base && (!components.Model3D?.source || components.ModelAnimation3D))
          report(id, "VisibilityRange3D", "base", "a base needs a rigid Model3D source");
        if (range.base && !(Number(range.deviation) > 0))
          report(id, "VisibilityRange3D", "deviation", "a base needs a positive deviation bound");
      }
      const opening = components.Opening3D;
      if (!opening) continue;
      for (const end of ["from", "to"]) {
        const ref = opening[end];
        if (end === "to" && !ref) continue;
        if (!ref || !visual(String(ref))?.Interior3D || (end === "to" && ref === opening.from))
          report(id, "Opening3D", end, "expected distinct Interior3D endpoints");
      }
      for (const [axis, size] of [
        ["u", "width"],
        ["v", "height"],
      ] as const) {
        if (Math.abs(Number(opening[axis] ?? 0)) + Number(opening[size] ?? 1) / 2 > 0.5)
          report(id, "Opening3D", size, "opening exceeds the boundary face");
      }
    }
  },
  groups: {
    graphics3d: { en: "3D", "zh-CN": "三维" },
    secondClip: { en: "Second clip", "zh-CN": "第二片段" },
  },
  components: [
    [
      VisibilityRange3D,
      {
        domain: "presentation",
        fields: {
          near: length,
          far: length,
          shadowFar: length,
          base: { asset: "model3d", inSteps: false },
          minimumDistance: length,
          deviation: length,
          tolerance: { min: 1e-9, unit: "px" },
          hysteresis: { min: 0, max: 0.99999994 },
        },
      },
    ],
    [Terrain3D, { domain: "presentation", fields: { ...drawable, stride: { min: 1 } } }],
    [Interior3D, { domain: "presentation" }],
    [
      Opening3D,
      {
        domain: "presentation",
        fields: { width: { min: 1e-9, max: 1 }, height: { min: 1e-9, max: 1 } },
      },
    ],
    [
      Fog3D,
      {
        domain: "presentation",
        fields: {
          color: { color: true },
          density: { min: 0 },
          start: length,
          baseY: { unit: "m" },
          falloff: { min: 0 },
        },
      },
    ],
    [
      Sky3D,
      { domain: "presentation", fields: { image: texture, yaw: { angle: true }, intensity } },
    ],
    [
      Primitive3D,
      {
        title: { "zh-CN": "三维几何体" },
        fields: { ...drawable, kind: { title: { "zh-CN": "形状" }, enumTitles: shapes } },
      },
    ],
    [
      Billboard3D,
      {
        title: { "zh-CN": "三维公告板" },
        fields: { ...drawable, texture, width: length, height: length },
      },
    ],
    [
      Model3D,
      {
        title: { "zh-CN": "三维模型" },
        version: 2,
        migrations: { 1: (fields) => fields },
        fields: {
          ...drawable,
          source: { asset: "model3d", inSteps: false, title: { "zh-CN": "模型文件" } },
          scene: { title: { "zh-CN": "模型场景" } },
          skin: { asset: "model3d", inSteps: false, title: { "zh-CN": "兼容蒙皮" } },
        },
      },
    ],
    [Cutaway3D, { fields: { feather: share, minCoverage: share } }],
    [
      Decal3D,
      {
        fields: {
          texture,
          layer,
          normalMap: texture,
          receiverMask: { ...layer, bits: true },
          width: { min: 1e-9 },
          height: { min: 1e-9 },
          depth: { min: 1e-9 },
          normalCos: { min: -1, max: 1 },
          opacity: share,
          alphaCutoff: share,
          tint: { color: true },
          blend: { enum: blendModes },
        },
      },
    ],
    [
      SurfaceOverride3D,
      {
        fields: {
          fields: { max: 63 },
          tint: { color: true },
          opacity: share,
          roughness: share,
          metalness: share,
          emission: { min: 0 },
          cutoff: share,
        },
      },
    ],
    [
      Surface3D,
      {
        version: 2,
        migrations: { 1: (fields) => fields },
        title: { "zh-CN": "三维材质" },
        fields: {
          blend: { enum: blendModes },
          slot: { title: { en: "Material slot", "zh-CN": "材质槽" } },
          kind: {
            title: { "zh-CN": "材质类型" },
            enumTitles: {
              basic: { en: "Unlit", "zh-CN": "无光照" },
              standard: { "zh-CN": "标准" },
              physical: { "zh-CN": "物理" },
            },
          },
          color: { color: true },
          texture,
          roughness: { ...share, onlyFor: lit, title: { "zh-CN": "粗糙度" } },
          metalness: { ...share, onlyFor: lit, title: { "zh-CN": "金属度" } },
          normalMap: { ...texture, onlyFor: lit, title: { "zh-CN": "法线贴图" } },
          emissive: { color: true, onlyFor: lit, title: { "zh-CN": "自发光颜色" } },
          emissiveMap: { ...texture, onlyFor: lit, title: { "zh-CN": "自发光贴图" } },
          emissiveIntensity: { min: 0, onlyFor: lit, title: { "zh-CN": "自发光强度" } },
          clearcoat: { ...share, onlyFor: physical, title: { "zh-CN": "清漆" } },
          clearcoatRoughness: { ...share, onlyFor: physical, title: { "zh-CN": "清漆粗糙度" } },
          side: {
            title: { "zh-CN": "渲染面" },
            enumTitles: {
              front: { "zh-CN": "正面" },
              back: { "zh-CN": "背面" },
              double: { "zh-CN": "双面" },
            },
          },
          alphaMode: {
            title: { "zh-CN": "透明模式" },
            enumTitles: {
              opaque: { "zh-CN": "不透明" },
              mask: { "zh-CN": "裁切" },
              blend: { "zh-CN": "混合" },
            },
          },
          opacity: { ...share, title: { "zh-CN": "不透明度" } },
          alphaCutoff: {
            ...share,
            title: { "zh-CN": "裁切阈值" },
            onlyFor: { field: "alphaMode", values: ["mask"] },
          },
        },
      },
    ],
    [
      Light3D,
      {
        version: 2,
        migrations: { 1: (fields) => fields },
        title: { "zh-CN": "三维光源" },
        fields: {
          kind: { title: { "zh-CN": "光源类型" }, enumTitles: lights },
          groundColor: { color: true, onlyFor: { field: "kind", values: ["hemisphere"] } },
          shadowNormalBias: shadowVolume,
          layer,
          color: { color: true },
          intensity,
          range: {
            ...length,
            onlyFor: { field: "kind", values: ["point", "spot"] },
            title: { "zh-CN": "范围" },
          },
          angle: {
            angle: true,
            min: 0,
            max: Math.PI / 2,
            onlyFor: spot,
            title: { "zh-CN": "半锥角" },
          },
          penumbra: { ...share, onlyFor: spot, title: { "zh-CN": "半影" } },
          castShadow: { ...castShadow, onlyFor: { field: "kind", values: ["directional"] } },
          shadowSize: { ...shadowVolume, title: { "zh-CN": "阴影范围" } },
          shadowNear: { ...shadowVolume, title: { "zh-CN": "阴影近平面" } },
          shadowFar: { ...shadowVolume, title: { "zh-CN": "阴影远平面" } },
        },
      },
    ],
    [
      Environment3D,
      {
        title: { "zh-CN": "三维环境" },
        fields: {
          image: { ...texture, title: { "zh-CN": "环境贴图" } },
          intensity,
          exposure: { min: 0, title: { "zh-CN": "曝光" } },
          toneMapping: {
            title: { "zh-CN": "色调映射" },
            enumTitles: {
              neutral: { "zh-CN": "中性" },
              aces: { en: "ACES filmic", "zh-CN": "ACES 电影" },
            },
          },
          shadows: { title: { "zh-CN": "阴影" } },
        },
      },
    ],
    [
      ModelAnimation3D,
      {
        title: { "zh-CN": "三维模型动画" },
        fields: {
          clip: { title: { "zh-CN": "动画片段" } },
          mode: { title: { "zh-CN": "播放模式" }, enumTitles: modes },
          speed: { title: { "zh-CN": "播放速度" } },
          seconds: { title: { "zh-CN": "本地时间" }, unit: "s" },
          clip2: { group: "secondClip", title: { en: "Clip", "zh-CN": "动画片段" } },
          mode2: {
            group: "secondClip",
            title: { en: "Mode", "zh-CN": "播放模式" },
            enumTitles: modes,
          },
          speed2: { group: "secondClip", title: { en: "Speed", "zh-CN": "播放速度" } },
          seconds2: {
            group: "secondClip",
            title: { en: "Seconds", "zh-CN": "本地时间" },
            unit: "s",
          },
          playing2: { group: "secondClip", title: { en: "Playing", "zh-CN": "播放" } },
          weight: { ...share, group: "secondClip", title: { "zh-CN": "混合权重" } },
        },
      },
    ],
  ],
  presets: [
    ...Object.entries(shapes).map(([kind, title]) =>
      definePreset({
        id: `graphics3d/${kind}`,
        category: "graphics3d",
        title,
        components: [
          [Transform3D, {}],
          [Primitive3D, { kind }],
          [Surface3D, {}],
        ],
      }),
    ),
    ...Object.entries(lights).map(([kind, title]) =>
      definePreset({
        id: `graphics3d/${kind}-light`,
        category: "graphics3d",
        title,
        components: [
          [Transform3D, {}],
          [Light3D, { kind }],
        ],
      }),
    ),
    definePreset({
      id: "graphics3d/billboard",
      category: "graphics3d",
      title: { "zh-CN": "公告板" },
      components: [
        [Transform3D, {}],
        [Billboard3D, {}],
      ],
    }),
    definePreset({
      id: "graphics3d/model",
      category: "graphics3d",
      title: { "zh-CN": "模型" },
      components: [
        [Transform3D, {}],
        [Model3D, {}],
      ],
    }),
    definePreset({
      id: "graphics3d/animated-model",
      category: "graphics3d",
      title: { "zh-CN": "动画模型" },
      components: [
        [Transform3D, {}],
        [Model3D, {}],
        [ModelAnimation3D, {}],
      ],
    }),
    definePreset({
      id: "graphics3d/environment-camera",
      category: "graphics3d",
      title: { "zh-CN": "带环境光的相机" },
      components: [
        [Transform3D, { z: 5 }],
        [Camera3D, {}],
        [Environment3D, {}],
      ],
    }),
  ],
});
