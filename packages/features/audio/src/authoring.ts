import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { Transform2D, Transform3D } from "@takten/transform";

import { AudioListener2D, AudioSource2D } from "./index";

import { AudioPortal3D, AudioZone3D, AudioListener3D, AudioSource3D } from "./spatial3d";

const viewportCenterX = {
  min: 0,
  max: 1,
  step: 0.01,
  advanced: true,
  title: { "zh-CN": "视口中心 X", en: "Viewport center X" },
} as const;
const body = {
  advanced: true,
  title: { "zh-CN": "忽略的自身刚体", en: "Body excluded from obstruction" },
} as const;
const sourceFields = (unit: string) =>
  ({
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
      min: 0,
      unit,
      title: { "zh-CN": "开始变小的距离", en: "Full volume within" },
    },
    maxDistance: { min: 0, unit, title: { "zh-CN": "听不见的距离", en: "Silent beyond" } },
    occludedGain: {
      min: 0,
      max: 1,
      step: 0.05,
      title: { en: "Obstructed gain", "zh-CN": "遮挡音量" },
    },
    occludedLowpassHz: { min: 0, max: 24000, unit: "Hz", title: { "zh-CN": "遮挡低通频率" } },
    occlusionSmooth: { min: 0, unit: "s", title: { "zh-CN": "遮挡平滑时间" } },
    mask: { advanced: true, title: { "zh-CN": "遮挡检测掩码", en: "Obstruction mask" } },
    layers: { advanced: true, title: { "zh-CN": "音源所属层", en: "Source layers" } },
    body,
  }) as const;

export const authoring = defineBuiltinAuthoring({
  internal: ["AudioActivation2D", "AudioActivation3D"],
  validateResolved(entities, _, report) {
    for (const [id, { components }] of entities) {
      for (const source of [AudioSource2D, AudioSource3D]) {
        const fields = components[source.name];
        if (!fields) continue;
        const min = Number(fields.minDistance ?? source.schema.minDistance.defaultValue);
        const max = Number(fields.maxDistance ?? source.schema.maxDistance.defaultValue);
        if (!(min >= 0 && min < max && Number.isFinite(max)))
          report(id, source.name, "maxDistance", "Expected 0 <= minDistance < maxDistance");
      }
      if (components.AudioZone3D && !components.Transform3D)
        report(id, "AudioZone3D", "", "Expected a Transform3D");
      if ((components.AudioSource3D || components.AudioListener3D) && !components.Transform3D)
        report(
          id,
          components.AudioSource3D ? "AudioSource3D" : "AudioListener3D",
          "",
          "Expected a Transform3D",
        );
      if (!components.AudioListener3D) continue;
      let current = entities.get(id);
      const visited = new Set<string>();
      while (current && !visited.has(current.id)) {
        visited.add(current.id);
        const pose = current.components.Transform3D;
        if (pose && ["scaleX", "scaleY", "scaleZ"].some((field) => (pose[field] ?? 1) !== 1)) {
          report(
            id,
            "AudioListener3D",
            "",
            "The listener and its ancestors require a rigid unit basis",
          );
          break;
        }
        current = current.parent ? entities.get(current.parent) : undefined;
      }
    }
  },
  components: [
    [
      AudioPortal3D,
      {
        title: { "zh-CN": "声学开口" },
        fields: { transmission: { min: 0, max: 1, title: { "zh-CN": "透声比例" } } },
      },
    ],
    [
      AudioZone3D,
      {
        title: { "zh-CN": "声学区域" },
        fields: {
          radius: { min: 0.001, unit: "m", title: { "zh-CN": "半径" } },
          blend: { min: 0, unit: "m", title: { "zh-CN": "过渡宽度" } },
          priority: { step: 1 },
          reverbSend: { min: 0, max: 1, title: { "zh-CN": "混响发送量" } },
          lowpassHz: { min: 0, max: 24000, unit: "Hz", title: { "zh-CN": "低通频率" } },
        },
      },
    ],
    [AudioSource2D, { title: { "zh-CN": "音源" }, fields: sourceFields("px") }],
    [
      AudioSource3D,
      { title: { "zh-CN": "3D 音源", en: "3D sound source" }, fields: sourceFields("m") },
    ],
    [
      AudioListener3D,
      { title: { "zh-CN": "3D 监听器", en: "3D listener" }, fields: { viewportCenterX, body } },
    ],
    [
      AudioListener2D,
      {
        title: { "zh-CN": "音频监听器" },
        fields: {
          panDistance: { min: 0, unit: "px", title: { "zh-CN": "声像距离", en: "Pan distance" } },
          viewportCenterX,
          body,
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "audio/source-3d",
      title: { en: "3D sound source", "zh-CN": "3D 音源" },
      category: "audio",
      components: [
        [Transform3D, {}],
        [AudioSource3D, {}],
      ],
    }),
    definePreset({
      id: "audio/listener-3d",
      title: { en: "3D listener", "zh-CN": "3D 监听器" },
      category: "audio",
      components: [
        [Transform3D, {}],
        [AudioListener3D, {}],
      ],
    }),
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
