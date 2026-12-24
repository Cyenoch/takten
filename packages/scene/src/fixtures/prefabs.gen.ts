// Generated from scenes and prefabs. Do not edit.
import { sceneEntitiesFor } from "@takten/scene/runtime";
import type { EntityId } from "@takten/ecs";
import type { PrefabFiles } from "@takten/scene";

export const sceneEntities = {
  "level.scene": sceneEntitiesFor<"p/body" | "p/eye" | "p/shell">("level.scene"),
};

export interface PresentationParts {
  "level.scene": "sky";
}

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
