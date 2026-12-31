import { editorLocale } from "./play";

const en = {
  tool: "Terrain brush",
  raise: "Raise",
  lower: "Lower",
  level: "Level",
  smooth: "Smooth",
  paint: "Paint",
  density: "Foliage",
  target: "Density",
  erase: "Erase foliage",
  circle: "Round brush",
  square: "Square brush",
  radius: "Radius",
  strength: "Strength",
  color: "Terrain tint",
  stroke: "Edit terrain",
  expired: "The terrain changed. The stroke was cancelled.",
  levelHint: "Match the height at the start of the stroke",
  gestures: "Drag to paint · Alt-drag to orbit · Esc to cancel",
};
const zh: typeof en = {
  tool: "地形笔刷",
  raise: "抬高",
  lower: "降低",
  level: "整平",
  smooth: "平滑",
  paint: "涂色",
  density: "植被",
  target: "密度",
  erase: "擦除植被",
  circle: "圆形笔刷",
  square: "方形笔刷",
  radius: "半径",
  strength: "强度",
  color: "地形颜色",
  stroke: "编辑地形",
  expired: "地形已变化，本笔已取消。",
  levelHint: "以落笔处的高度为准",
  gestures: "拖动落笔 · 按住 Alt 拖动旋转视角 · Esc 取消",
};

export const terrain = editorLocale === "zh-CN" ? zh : en;
