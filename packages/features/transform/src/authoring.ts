import { defineBuiltinAuthoring, definePreset } from "@takten/scene";

import { CopyTransform, Inherit2D, Transform2D } from "./index";

export const authoring = defineBuiltinAuthoring({
  // `transform.propagate` computes them.
  internal: ["GlobalTransform2D", "PrevGlobalTransform2D"],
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
