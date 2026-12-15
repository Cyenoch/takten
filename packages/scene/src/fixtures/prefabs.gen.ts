// Generated from *.prefab. Do not edit.
import type { EntityId } from "@takten/ecs";
import type { PrefabFiles } from "@takten/scene";

interface Components {
  Follow: {
    target: EntityId;
    speed: number;
  };
  Health: {
    max: number;
  };
  Path: {
    xs: readonly number[];
  };
  Sprite: {
    texture: number;
    blend: 0 | 1;
  };
  Transform2D: {
    x: number;
    y: number;
    rotation: number;
    scaleX: number;
    scaleY: number;
  };
}

export interface PrefabShapes {
  "enemies/nest": {
    base: Pick<Components, "Transform2D">;
    "slime-1/body": Pick<Components, "Health" | "Sprite" | "Transform2D">;
    "slime-1/eye": Pick<Components, "Follow" | "Path" | "Transform2D">;
    "slime-1/shell": never;
  };
  slime: {
    body: Pick<Components, "Health" | "Sprite" | "Transform2D">;
    eye: Pick<Components, "Follow" | "Path" | "Transform2D">;
    shell: never;
  };
  wall: {
    wall: never;
  };
}

export const prefabFiles: PrefabFiles<PrefabShapes> = {
  "enemies/nest": "prefabs/enemies/nest.prefab",
  slime: "prefabs/slime.prefab",
  wall: "prefabs/wall.prefab",
};
