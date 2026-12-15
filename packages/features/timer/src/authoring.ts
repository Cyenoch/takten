import { defineBuiltinAuthoring, definePreset } from "@takten/scene";

import { Lifetime, Timer } from "./index";

export const authoring = defineBuiltinAuthoring({
  components: [
    [
      Timer,
      {
        title: { "zh-CN": "计时器" },
        fields: {
          first: { min: 0, unit: "s", title: { "zh-CN": "首次触发时间", en: "First after" } },
          interval: { min: 0, unit: "s", title: { "zh-CN": "触发间隔" } },
          repeat: { min: -1, title: { "zh-CN": "重复次数", en: "Repeats" } },
          tag: { title: { "zh-CN": "标记" } },
          startStep: { state: true, title: { "zh-CN": "开始时的步数" } },
          fired: { state: true, title: { "zh-CN": "已触发次数", en: "Times fired" } },
        },
      },
    ],
    [
      Lifetime,
      {
        title: { "zh-CN": "存在时间" },
        fields: {
          remaining: { min: 0, unit: "s", title: { "zh-CN": "剩余时间", en: "Time left" } },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "timer/timer",
      title: { "zh-CN": "计时器" },
      category: "logic",
      components: [[Timer, { first: 1, interval: 1, repeat: -1 }]],
    }),
  ],
});
