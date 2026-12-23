import { readerKind } from "@takten/commands";
import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { PATH_LOOP, PATH_ONCE, PATH_PING_PONG, PathFollow } from "./index";
import { readPath } from "./paths";

/** Makes path files editable: list it in the `dataKinds` of the project. */
export const pathKind = readerKind({ suffix: ".path.json", read: readPath });

export const authoring = defineBuiltinAuthoring({
  components: [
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
