import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { Transform2D, Transform3D } from "@takten/transform";

import {
  Camera2D,
  Camera3D,
  CameraRig3D,
  CameraShake,
  CameraTarget,
  CameraZone,
  FovMode,
  VisibilityNotifier,
  VisibilityNotifier3D,
} from "./index";

const length = { min: 0, unit: "px" };
const fraction = { min: 0, max: 1, step: 0.01 };

const cameraFields = {
  active: { title: { "zh-CN": "启用", en: "Active" } },
  order: { title: { "zh-CN": "绘制顺序", en: "Drawing order" } },
  clearColor: { color: true, title: { "zh-CN": "背景颜色", en: "Background color" } },
  layerMask: {
    names: "layer",
    bits: true,
    title: { "zh-CN": "显示的图层", en: "Layers shown" },
  },
  viewportX: { ...fraction, group: "viewport", title: { "zh-CN": "视口 X" } },
  viewportY: { ...fraction, group: "viewport", title: { "zh-CN": "视口 Y" } },
  viewportWidth: {
    ...fraction,
    min: 0.001,
    group: "viewport",
    title: { "zh-CN": "视口宽度" },
  },
  viewportHeight: {
    ...fraction,
    min: 0.001,
    group: "viewport",
    title: { "zh-CN": "视口高度" },
  },
} as const;

const orbit = { onlyFor: { field: "mode", values: ["orbit"] } } as const;
const offset = { unit: "m", onlyFor: { field: "mode", values: ["follow"] } } as const;
const pitch = { ...orbit, angle: true, min: -Math.PI / 2, max: Math.PI / 2 } as const;
const protection = { onlyFor: { field: "protect", values: [true] } } as const;

const bound = {
  unit: "px",
  group: "bounds",
  onlyFor: { field: "bounded", values: [true] },
} as const;

export const authoring = defineBuiltinAuthoring({
  groups: {
    follow: { "zh-CN": "跟随" },
    bounds: { "zh-CN": "范围限制", en: "Limits" },
    viewport: { "zh-CN": "视口" },
  },
  components: [
    [
      Camera2D,
      {
        title: { "zh-CN": "相机" },
        fields: {
          ...cameraFields,
          zoom: { min: 0.001, step: 0.1, title: { "zh-CN": "缩放" } },
          viewHeight: { ...length, title: { "zh-CN": "可见高度" } },
          fovMode: {
            enum: {
              height: FovMode.Height,
              "min-span": FovMode.MinSpan,
              "equal-area": FovMode.EqualArea,
            },
            enumTitles: {
              height: { "zh-CN": "固定高度", en: "Height" },
              "min-span": { "zh-CN": "最小跨度", en: "Min span" },
              "equal-area": { "zh-CN": "等面积", en: "Equal area" },
            },
            advanced: true,
            title: { "zh-CN": "视野缩放模式", en: "FOV mode" },
          },
          refAspect: {
            min: 0.001,
            step: 0.01,
            advanced: true,
            onlyFor: { field: "fovMode", values: ["min-span", "equal-area"] },
            title: { "zh-CN": "参考宽高比", en: "Reference aspect" },
          },
          minVisibleWorldSpan: {
            ...length,
            advanced: true,
            title: { "zh-CN": "最小可见世界跨度", en: "Min visible world span" },
          },
          pixelSize: { ...length, advanced: true, title: { "zh-CN": "像素大小" } },
          pixelSnap: { advanced: true, title: { "zh-CN": "对齐像素", en: "Snap to pixels" } },
          rotation: { angle: true },
          offsetX: { unit: "px", group: "follow" },
          offsetY: { unit: "px", group: "follow" },
          follow: { group: "follow", title: { "zh-CN": "跟随目标" } },
          smoothing: {
            min: 0,
            step: 0.05,
            unit: "s",
            group: "follow",
            title: { "zh-CN": "跟随延迟", en: "Follow delay" },
          },
          deadZoneX: {
            ...length,
            group: "follow",
            title: { "zh-CN": "不跟随范围 X", en: "Dead zone X" },
          },
          deadZoneY: {
            ...length,
            group: "follow",
            title: { "zh-CN": "不跟随范围 Y", en: "Dead zone Y" },
          },
          lookahead: {
            min: 0,
            step: 0.05,
            unit: "s",
            group: "follow",
            title: { "zh-CN": "提前量", en: "Look ahead" },
          },
          lookaheadLimit: {
            ...fraction,
            group: "follow",
            title: { "zh-CN": "提前量上限", en: "Look ahead limit" },
          },
          zoomSmoothing: {
            min: 0,
            step: 0.05,
            unit: "s",
            group: "follow",
            title: { "zh-CN": "缩放延迟", en: "Zoom delay" },
          },
          group: { group: "follow", title: { "zh-CN": "取景组", en: "Target group" } },
          minZoom: {
            min: 0.001,
            step: 0.05,
            group: "follow",
            title: { "zh-CN": "取景组最小缩放", en: "Smallest zoom for the group" },
          },
          zones: { group: "bounds", title: { "zh-CN": "使用相机区域", en: "Use camera zones" } },
          bounded: { group: "bounds", title: { "zh-CN": "限制范围", en: "Limit the view" } },
          minX: { ...bound, title: { "zh-CN": "最小 X" } },
          minY: { ...bound, title: { "zh-CN": "最小 Y" } },
          maxX: { ...bound, title: { "zh-CN": "最大 X" } },
          maxY: { ...bound, title: { "zh-CN": "最大 Y" } },
        },
      },
    ],
    [
      Camera3D,
      {
        title: { en: "3D camera", "zh-CN": "3D 相机" },
        version: 3,
        migrations: { 1: (fields) => fields, 2: (fields) => fields },
        fields: {
          ...cameraFields,
          occlusionCulling: {
            title: { en: "Occlusion culling", "zh-CN": "遮挡剔除" },
            enumTitles: {
              off: { en: "Off", "zh-CN": "关闭" },
              auto: { en: "Automatic", "zh-CN": "自动" },
            },
            advanced: true,
          },
          transparency: {
            title: { en: "Transparency", "zh-CN": "透明混合" },
            enumTitles: {
              sorted: { en: "Back to front", "zh-CN": "从后向前" },
              wboit: { en: "Weighted blending", "zh-CN": "加权混合" },
            },
          },
          projection: {
            title: { "zh-CN": "投影方式" },
            enumTitles: {
              perspective: { en: "Perspective", "zh-CN": "透视" },
              orthographic: { en: "Orthographic", "zh-CN": "正交" },
            },
          },
          fovY: {
            title: { en: "Vertical field of view", "zh-CN": "垂直视野角" },
            angle: true,
            min: 0,
            max: Math.PI,
            onlyFor: { field: "projection", values: ["perspective"] },
          },
          height: {
            title: { en: "Vertical span", "zh-CN": "可见高度" },
            min: 0,
            unit: "m",
            onlyFor: { field: "projection", values: ["orthographic"] },
          },
          near: { title: { en: "Near plane", "zh-CN": "近裁剪面" }, min: 0, unit: "m" },
          far: { title: { en: "Far plane", "zh-CN": "远裁剪面" }, min: 0, unit: "m" },
        },
      },
    ],
    [
      CameraRig3D,
      {
        title: { en: "3D camera rig", "zh-CN": "3D 相机跟随" },
        fields: {
          subject: { title: { en: "Subject", "zh-CN": "跟随目标" } },
          mode: {
            title: { "zh-CN": "模式" },
            enumTitles: { follow: { "zh-CN": "跟随" }, orbit: { "zh-CN": "环绕" } },
          },
          frame: {
            title: { en: "Offset space", "zh-CN": "偏移坐标系" },
            enumTitles: { world: { "zh-CN": "世界" }, subject: { "zh-CN": "目标" } },
          },
          pivotX: { unit: "m", title: { "zh-CN": "支点 X" } },
          pivotY: { unit: "m", title: { "zh-CN": "支点 Y" } },
          pivotZ: { unit: "m", title: { "zh-CN": "支点 Z" } },
          offsetX: { ...offset, title: { "zh-CN": "偏移 X" } },
          offsetY: { ...offset, title: { "zh-CN": "偏移 Y" } },
          offsetZ: { ...offset, title: { "zh-CN": "偏移 Z" } },
          yaw: { ...orbit, angle: true, title: { "zh-CN": "水平角" } },
          pitch: { ...pitch, title: { "zh-CN": "俯仰角" } },
          minPitch: { ...pitch, title: { en: "Min pitch", "zh-CN": "最小俯仰角" } },
          maxPitch: { ...pitch, title: { en: "Max pitch", "zh-CN": "最大俯仰角" } },
          distance: { ...orbit, min: 0, unit: "m", title: { "zh-CN": "距离" } },
          minDistance: { ...orbit, min: 0.001, unit: "m", title: { "zh-CN": "最短距离" } },
          maxDistance: { ...orbit, min: 0.001, unit: "m", title: { "zh-CN": "最长距离" } },
          smoothing: { min: 0, unit: "s", title: { "zh-CN": "跟随平滑时间" } },
          clock: {
            title: { "zh-CN": "时钟" },
            enumTitles: { real: { "zh-CN": "真实时间" }, scaled: { "zh-CN": "游戏时间" } },
          },
          protect: { title: { en: "Protect near plane", "zh-CN": "防止穿墙" } },
          margin: { ...protection, min: 0, unit: "m", title: { "zh-CN": "安全间距" } },
          recovery: { ...protection, min: 0, unit: "s", title: { "zh-CN": "回退时间" } },
          layers: { ...protection, min: 0, max: 65535, title: { "zh-CN": "碰撞层" } },
          mask: { ...protection, min: 0, max: 65535, title: { "zh-CN": "检测掩码" } },
          exclude: { ...protection, title: { "zh-CN": "排除对象" } },
        },
      },
    ],
    [
      CameraShake,
      {
        title: { "zh-CN": "相机震动" },
        fields: {
          decay: { min: 0, title: { "zh-CN": "每秒衰减", en: "Decay per second" } },
          maxOffset: { ...length, title: { "zh-CN": "最大偏移" } },
          maxRotation: { min: 0, angle: true, title: { "zh-CN": "最大旋转" } },
          frequency: { min: 0, unit: "Hz", title: { "zh-CN": "频率" } },
          insideBounds: { title: { "zh-CN": "不超出限制范围", en: "Stay inside the limits" } },
          depthMetres: {
            min: 0.001,
            unit: "m",
            advanced: true,
            title: { en: "Reference depth", "zh-CN": "参考深度" },
          },
          maxDolly: {
            min: 0,
            unit: "m",
            advanced: true,
            title: { en: "Max dolly", "zh-CN": "最大纵深偏移" },
          },
          maxYaw: {
            min: 0,
            angle: true,
            advanced: true,
            title: { en: "Max yaw", "zh-CN": "最大偏航角" },
          },
          maxPitch: {
            min: 0,
            angle: true,
            advanced: true,
            title: { en: "Max pitch", "zh-CN": "最大俯仰角" },
          },
        },
      },
    ],
    [
      CameraTarget,
      {
        title: { "zh-CN": "取景目标" },
        fields: {
          group: { title: { "zh-CN": "取景组", en: "Target group" } },
          weight: { min: 0, title: { "zh-CN": "权重" } },
          radius: length,
        },
      },
    ],
    [
      CameraZone,
      {
        title: { "zh-CN": "相机区域" },
        fields: {
          width: length,
          height: length,
        },
      },
    ],
    [
      VisibilityNotifier,
      {
        title: { "zh-CN": "可见性检测" },
        fields: {
          x: { unit: "px", title: { "zh-CN": "中心 X", en: "Center X" } },
          y: { unit: "px", title: { "zh-CN": "中心 Y", en: "Center Y" } },
          width: length,
          height: length,
        },
      },
    ],
    [
      VisibilityNotifier3D,
      {
        title: { en: "3D visibility notifier", "zh-CN": "3D 可见性检测" },
        fields: {
          x: { unit: "m", title: { en: "Center X", "zh-CN": "中心 X" } },
          y: { unit: "m", title: { en: "Center Y", "zh-CN": "中心 Y" } },
          z: { unit: "m", title: { en: "Center Z", "zh-CN": "中心 Z" } },
          hx: { min: 0, unit: "m", title: { en: "Half extent X", "zh-CN": "半尺寸 X" } },
          hy: { min: 0, unit: "m", title: { en: "Half extent Y", "zh-CN": "半尺寸 Y" } },
          hz: { min: 0, unit: "m", title: { en: "Half extent Z", "zh-CN": "半尺寸 Z" } },
          mask: {
            names: "layer",
            bits: true,
            title: { en: "Layer mask", "zh-CN": "图层掩码" },
          },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "camera/camera",
      title: { "zh-CN": "相机" },
      category: "cameras",
      components: [
        [Transform2D, {}],
        [Camera2D, {}],
      ],
    }),
    definePreset({
      id: "camera/camera-3d",
      title: { en: "3D camera", "zh-CN": "3D 相机" },
      category: "cameras",
      components: [
        [Transform3D, { z: 5 }],
        [Camera3D, {}],
      ],
    }),
    definePreset({
      id: "camera/zone",
      title: { "zh-CN": "相机区域" },
      category: "cameras",
      components: [
        [Transform2D, {}],
        [CameraZone, { width: 640, height: 360 }],
      ],
    }),
    definePreset({
      id: "camera/visibility-notifier",
      title: { "zh-CN": "可见性检测" },
      category: "cameras",
      components: [
        [Transform2D, {}],
        [VisibilityNotifier, {}],
      ],
    }),
    definePreset({
      id: "camera/visibility-notifier-3d",
      title: { en: "3D visibility notifier", "zh-CN": "3D 可见性检测" },
      category: "cameras",
      components: [
        [Transform3D, {}],
        [VisibilityNotifier3D, {}],
      ],
    }),
  ],
});
