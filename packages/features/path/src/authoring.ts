import { getData, readerKind } from "@takten/commands";
import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { PATH_LOOP, PATH_ONCE, PATH_PING_PONG, PathFollow, PathTerrain2D } from "./index";
import { readPath } from "./paths";

/** Makes path files editable: list it in the `dataKinds` of the project. */
export const pathKind = readerKind({
  suffix: ".path.json",
  read: readPath,
  assetIssues: {
    "PathTerrain2D.path": (data) =>
      getData(data, ["terrain"])
        ? undefined
        : "Choose a path with a terrain profile or set its surface in Assets.",
  },
});

export const authoring = defineBuiltinAuthoring({
  internal: ["PathTerrainPart"],
  components: [
    [
      PathTerrain2D,
      {
        title: { "zh-CN": "曲线地形", en: "Path Terrain" },
        fields: {
          path: { asset: "path", inSteps: true, title: { "zh-CN": "路径" } },
          fillTexture: { asset: "texture", inSteps: false, title: { "zh-CN": "填充贴图" } },
          edgeTexture: { asset: "texture", inSteps: false, title: { "zh-CN": "边缘贴图" } },
          fillTint: { color: true, title: { "zh-CN": "填充色" } },
          edgeTint: { color: true, title: { "zh-CN": "边缘色" } },
          layer: { names: "layer" },
        },
      },
    ],
    [
      PathFollow,
      {
        version: 2,
        migrations: { 1: (fields) => fields },
        title: { "zh-CN": "沿路径移动" },
        fields: {
          path: { asset: "path", inSteps: true, title: { "zh-CN": "路径" } },
          distance: {
            min: 0,
            unit: "px",
            title: { "zh-CN": "沿路径的距离", en: "Distance along the path" },
          },
          speed: { unit: "px/s", title: { "zh-CN": "速度" } },
          loop: {
            enum: { once: PATH_ONCE, loop: PATH_LOOP, "ping-pong": PATH_PING_PONG },
            title: { "zh-CN": "循环方式" },
          },
          rotate: { title: { "zh-CN": "随路径转向", en: "Turn with the path" } },
          offset: { unit: "px", title: { "zh-CN": "侧向偏移", en: "Sideways offset" } },
          easeDistance: {
            min: 0,
            unit: "px",
            title: { "zh-CN": "加减速距离", en: "Distance to speed up and slow down" },
          },
          backwards: { advanced: true, title: { "zh-CN": "正在返回", en: "On the way back" } },
          waiting: { advanced: true, title: { "zh-CN": "剩余停留步数", en: "Steps left to wait" } },
          sampleStep: { state: true, title: { "zh-CN": "采样步" } },
          sampleLength: {
            state: true,
            unit: "px",
            title: { "zh-CN": "采样路径长度", en: "Sampled path length" },
          },
          crossedGap: { state: true, title: { "zh-CN": "路径跳转", en: "Path discontinuity" } },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "path/terrain",
      title: { "zh-CN": "曲线地形", en: "Path Terrain" },
      category: "graphics",
      components: [
        [Transform2D, {}],
        [PathTerrain2D, {}],
      ],
    }),
    definePreset({
      id: "path/follower",
      title: { "zh-CN": "沿路径移动" },
      category: "logic",
      components: [
        [Transform2D, {}],
        [PathFollow, { speed: 100, loop: "loop" }],
      ],
    }),
  ],
});
