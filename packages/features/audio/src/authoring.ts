import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { AudioListener2D, AudioSource2D } from "./index";

const length = { min: 0, unit: "px" };

export const authoring = defineBuiltinAuthoring({
  components: [
    [
      AudioSource2D,
      {
        title: { "zh-CN": "音源" },
        fields: {
          sound: { asset: "sound", inSteps: false, title: { "zh-CN": "声音" } },
          bus: {
            names: "bus",
            // Every project has these three.
            enumTitles: {
              master: { "zh-CN": "主总线" },
              music: { "zh-CN": "音乐" },
              sfx: { "zh-CN": "音效", en: "Sound effects" },
            },
            title: { "zh-CN": "音频总线", en: "Audio bus" },
          },
          volume: { min: 0, step: 0.05, title: { "zh-CN": "音量" } },
          pitch: { min: 0.01, step: 0.05, title: { "zh-CN": "音高" } },
          priority: { step: 1 },
          minDistance: {
            ...length,
            title: { "zh-CN": "开始变小的距离", en: "Full volume within" },
          },
          maxDistance: { ...length, title: { "zh-CN": "听不见的距离", en: "Silent beyond" } },
        },
      },
    ],
    [
      AudioListener2D,
      {
        title: { "zh-CN": "音频监听器" },
        fields: {
          panDistance: { ...length, title: { "zh-CN": "声像距离", en: "Pan distance" } },
          viewportCenterX: {
            min: 0,
            max: 1,
            step: 0.01,
            advanced: true,
            title: { "zh-CN": "视口中心 X", en: "Viewport center X" },
          },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "audio/source",
      title: { "zh-CN": "音源" },
      category: "audio",
      components: [
        [Transform2D, {}],
        [AudioSource2D, {}],
      ],
    }),
    definePreset({
      id: "audio/listener",
      title: { "zh-CN": "音频监听器" },
      category: "audio",
      components: [
        [Transform2D, {}],
        [AudioListener2D, {}],
      ],
    }),
  ],
});
