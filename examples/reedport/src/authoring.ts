import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as scene } from "@takten/scene/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { authoring as render } from "@takten/render/authoring";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as tilemap } from "@takten/tilemap/authoring";
import { authoring as navigation } from "@takten/navigation/authoring";
import { names, gameComponents } from "./game";
export const registry: ComponentRegistry = new ComponentRegistry({ names }).use(
  scene,
  transform,
  render,
  sprite,
  camera,
  tilemap,
  navigation,
  defineAuthoring({ components: gameComponents }),
);
import { tilemapCommands, tilemapKind, tilesetKind } from "@takten/tilemap/authoring";
export const dataKinds = [tilesetKind, tilemapKind];
export const commands = [...tilemapCommands];
