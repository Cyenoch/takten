import { defineBuiltinAuthoring } from "@takten/scene";

import { SmoothCorrection2D } from "./smoothing";

export const authoring = defineBuiltinAuthoring({
  components: [
    [
      SmoothCorrection2D,
      {
        title: { "zh-CN": "平滑网络修正" },
        fields: {
          speed: {
            min: 0,
            unit: "px/s",
            title: { "zh-CN": "追赶速度", en: "Catch-up speed" },
          },
          turnSpeed: {
            min: 0,
            unit: "rad/s",
            title: { "zh-CN": "转动追赶速度", en: "Catch-up turn speed" },
          },
          snapAbove: { min: 0, unit: "px", title: { "zh-CN": "直接跳转的距离", en: "Jump above" } },
        },
      },
    ],
  ],
  // Added by `WorldHost.share` and on the clients: which entities are shared, and with whom, is decided at runtime.
  internal: ["Networked"],
});
