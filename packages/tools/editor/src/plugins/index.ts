import type { AnyToolPlugin } from "../client/api";
import { anchorPlugin } from "./anchor";
import { animationPlugin } from "./animation";
import { assetsPlugin } from "./assets";
import { handlesPlugin } from "./handles";
import { i18nPlugin } from "./i18n";
import { outlinesPlugin } from "./outlines";
import { particlesPlugin } from "./particles";
import { pathsPlugin } from "./paths";
import { performancePlugin } from "./performance";
import { tablesPlugin } from "./tables";
import { tilemapPlugin } from "./tilemap";
import { transformPlugin } from "./transform";
import { uiInspectorPlugin } from "./uiInspector";
import { uiPreviewPlugin } from "./uiPreview";
import { voxelPlugin } from "./voxel";
import { wfcPlugin } from "./wfc";

/** Parts of the editor for single features, one folder each. They import only `../client/api` and each other. */
export const plugins: readonly AnyToolPlugin[] = [
  transformPlugin,
  outlinesPlugin,
  handlesPlugin,
  anchorPlugin,
  pathsPlugin,
  assetsPlugin,
  performancePlugin,
  uiInspectorPlugin,
  uiPreviewPlugin,
  animationPlugin,
  particlesPlugin,
  tilemapPlugin,
  voxelPlugin,
  wfcPlugin,
  tablesPlugin,
  i18nPlugin,
];
