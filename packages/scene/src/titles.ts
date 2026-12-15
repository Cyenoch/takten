/** A name for people. Documents and commands only use the key it belongs to. */
export interface Title {
  readonly en: string;
  readonly "zh-CN": string;
}

/** `en` is made from the key if it is left out: `nine-slice` is "Nine slice", `halfWidth` "Half width" and
 * `RigidBody2D` "Rigid body 2D". */
export type TitleHint = Partial<Title>;

/** Names of the groups that packages of the engine share: categories of presets, and groups of fields. */
export const GROUPS: Readonly<Record<string, TitleHint>> = {
  basic: { "zh-CN": "基础" },
  sprites: { "zh-CN": "精灵" },
  shapes: { "zh-CN": "形状" },
  text: { "zh-CN": "文字" },
  particles: { "zh-CN": "粒子" },
  lights: { "zh-CN": "光照" },
  cameras: { "zh-CN": "相机" },
  physics: { "zh-CN": "物理" },
  tilemaps: { "zh-CN": "瓦片地图" },
  animation: { "zh-CN": "动画" },
  navigation: { "zh-CN": "导航" },
  audio: { "zh-CN": "音频" },
  logic: { "zh-CN": "逻辑" },
  shadows: { "zh-CN": "阴影" },
  borders: { "zh-CN": "边框" },
};

/** Fields that mean the same in every component, so that they have one name. A `title` of the field comes first. */
export const FIELDS: ReadonlyMap<string, TitleHint> = new Map(
  Object.entries({
    alpha: "不透明度",
    anchorX: "锚点 X",
    anchorY: "锚点 Y",
    color: "颜色",
    enabled: "启用",
    flipX: "翻转 X",
    flipY: "翻转 Y",
    height: "高度",
    layer: "图层",
    loop: "循环",
    offsetX: "偏移 X",
    offsetY: "偏移 Y",
    playing: "播放",
    priority: "优先级",
    radius: "半径",
    rotation: "旋转",
    scaleX: "缩放 X",
    scaleY: "缩放 Y",
    target: "目标",
    texture: "贴图",
    tint: "染色",
    visible: "显示",
    width: "宽度",
    zIndex: "层内顺序",
  }).map(([key, name]) => [key, { "zh-CN": name }]),
);

/** Values that mean the same in every enum. `enumTitles` of the field comes first. */
export const VALUES: ReadonlyMap<string, TitleHint> = new Map(
  Object.entries({
    add: "相加",
    auto: "自动",
    center: "居中",
    clamp: "边缘延伸",
    high: "高",
    loop: "循环",
    low: "低",
    medium: "中",
    mirror: "镜像重复",
    none: "无",
    once: "一次",
    "ping-pong": "往返",
    repeat: "重复",
    stretch: "拉伸",
    subtract: "相减",
    tile: "平铺",
  }).map(([key, name]) => [key, { "zh-CN": name }]),
);

function english(key: string): string {
  const words = key
    .replaceAll("-", " ")
    .replaceAll(/([a-z])([A-Z0-9])/g, "$1 $2")
    .replaceAll(/[A-Z](?=[a-z])/g, (letter) => letter.toLowerCase());
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Without a Chinese name that is the key, for a preset the last part of its id. */
export function titleOf(id: string, hint: TitleHint = {}): Title {
  const key = id.slice(id.lastIndexOf("/") + 1);
  return { en: hint.en ?? english(key), "zh-CN": hint["zh-CN"] ?? key };
}
