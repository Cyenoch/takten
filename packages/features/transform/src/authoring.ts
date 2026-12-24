import { defineBuiltinAuthoring, definePreset } from "@takten/scene";

import { CopyTransform, Inherit2D, StaticTransform3D, Transform2D, Transform3D } from "./index";

export const authoring = defineBuiltinAuthoring({
  internal: ["GlobalTransform2D", "PrevGlobalTransform2D", "GlobalTransform3D", "PrevTransform3D"],
  components: [
    [
      Transform2D,
      {
        title: { "zh-CN": "变换" },
        fields: {
          x: { unit: "px", title: { "zh-CN": "位置 X", en: "Position X" } },
          y: { unit: "px", title: { "zh-CN": "位置 Y", en: "Position Y" } },
          rotation: { angle: true },
        },
      },
    ],
    [
      Transform3D,
      {
        title: { "zh-CN": "三维变换" },
        fields: {
          x: { unit: "m", title: { "zh-CN": "位置 X", en: "Position X" } },
          y: { unit: "m", title: { "zh-CN": "位置 Y", en: "Position Y" } },
          z: { unit: "m", title: { "zh-CN": "位置 Z", en: "Position Z" } },
          qx: { title: { "zh-CN": "四元数 X", en: "Quaternion X" } },
          qy: { title: { "zh-CN": "四元数 Y", en: "Quaternion Y" } },
          qz: { title: { "zh-CN": "四元数 Z", en: "Quaternion Z" } },
          qw: { title: { "zh-CN": "四元数 W", en: "Quaternion W" } },
          scaleZ: { title: { "zh-CN": "缩放 Z", en: "Scale Z" } },
        },
      },
    ],
    [StaticTransform3D, { title: { "zh-CN": "静态三维变换" } }],
    [
      CopyTransform,
      {
        title: { "zh-CN": "复制变换" },
        fields: {
          position: { title: { "zh-CN": "复制位置", en: "Copy position" } },
          rotation: { title: { "zh-CN": "复制旋转", en: "Copy rotation" } },
          scale: { title: { "zh-CN": "复制缩放", en: "Copy scale" } },
          global: { title: { "zh-CN": "按世界坐标", en: "In world space" } },
        },
      },
    ],
    [
      Inherit2D,
      {
        title: { "zh-CN": "继承父级变换" },
        fields: {
          position: { title: { "zh-CN": "继承位置", en: "Inherit position" } },
          rotation: { title: { "zh-CN": "继承旋转", en: "Inherit rotation" } },
          scale: { title: { "zh-CN": "继承缩放", en: "Inherit scale" } },
          within: { advanced: true, title: { "zh-CN": "始终跟随的上级", en: "Always follows" } },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "transform/empty",
      title: { "zh-CN": "空实体" },
      category: "basic",
      components: [[Transform2D, {}]],
    }),
    definePreset({
      id: "transform/copy-transform",
      title: { "zh-CN": "复制变换" },
      category: "logic",
      components: [
        [Transform2D, {}],
        [CopyTransform, {}],
      ],
    }),
  ],
});
