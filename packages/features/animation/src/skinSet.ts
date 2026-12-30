import type { Sockets2D } from "./attachments";
import { defineComponent, u32, type EntityId, type World } from "@takten/ecs";
import { NO_ASSET } from "@takten/assets";
import { Sprite } from "@takten/sprite";

import { AnimationPlayer, AnimationStateMachine } from "./components";
import type { SkinSetData } from "./data";
import type { AnimationsApi } from "./library";
import { PartFinder, partId } from "./parts";
import { SkinnedMesh2D } from "./skin";

/**
 * The look of an animated entity: textures, anchors and meshes of its parts. Change `set` at any time; what plays goes
 * on. A part that a set does not name stays as it is, so sets to choose from name the same parts.
 */
export const SkinSet = defineComponent(
  "SkinSet",
  {
    /** Handle from `Animations.skinSet`; 0 leaves everything as it is. */
    set: u32(NO_ASSET),
    /** Written by the engine: the one the parts have now. Set it to 0 after adding a part, to dress that one too. */
    shown: u32(NO_ASSET),
  },
  { storage: "sparse", capacity: 1024 },
);

/** A skin set ready to use. */
export interface LoadedSkinSet {
  readonly name: string;
  readonly parts: readonly {
    readonly part: number;
    readonly sockets?: Sockets2D;
    /** Undefined leaves the one that is there. */
    readonly texture: number | undefined;
    readonly skin: number | undefined;
    readonly anchorX: number;
    readonly anchorY: number;
  }[];
}

/** Looks up everything the set needs, which starts loading it. */
export function loadSkinSet(
  name: string,
  { parts }: SkinSetData,
  resolve: (kind: string, path: string) => number,
): LoadedSkinSet {
  return {
    name,
    parts: Object.entries(parts).map(
      ([part, { texture, skin, sockets, anchorX = 0.5, anchorY = 0.5 }]) => ({
        part: partId(part),
        ...(sockets && { sockets }),
        texture:
          typeof texture === "string"
            ? resolve("texture", texture)
            : texture === null
              ? 0
              : undefined,
        skin: skin === undefined ? undefined : resolve("skin", skin),
        anchorX,
        anchorY,
      }),
    ),
  };
}

/** Applies a loaded set to the named parts of one entity. */
export function dressSkinSet(
  world: World,
  parts: PartFinder,
  entity: EntityId,
  { parts: looks }: LoadedSkinSet,
): void {
  parts.begin(entity);
  for (const { part, texture, skin, anchorX, anchorY } of looks) {
    const target = parts.find(part);
    if (target === undefined) continue;
    if (world.has(target, SkinnedMesh2D)) {
      if (skin !== undefined) world.setField(target, SkinnedMesh2D, "skin", skin);
      if (texture !== undefined) world.setField(target, SkinnedMesh2D, "texture", texture);
    } else if (texture !== undefined && world.has(target, Sprite)) {
      world.set(target, Sprite, { texture, anchorX, anchorY });
    }
  }
}

/** Dresses the parts of every entity whose set has changed. Parts that are not there are left out, as in clips. */
export function createDressing(world: World, library: AnimationsApi): () => void {
  const q = world.query(SkinSet);
  const [s] = q.cursors;
  const parts = new PartFinder(
    world,
    (e) => world.has(e, AnimationPlayer) || world.has(e, AnimationStateMachine),
  );
  return () => {
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      if (s.set === s.shown) continue;
      if (s.set !== 0) dressSkinSet(world, parts, e, library.skinSetOf(s.set));
      s.shown = s.set;
    }
  };
}
