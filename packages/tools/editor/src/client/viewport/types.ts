import type { EntityId } from "@takten/ecs";
import type { App } from "@takten/core";
import type { Mat2d, Rect, Vec2 } from "@takten/math";
import type { DebugDraw } from "@takten/render";
import type { ResolvedDocument } from "@takten/scene";
import type { ComponentType as ReactComponent } from "react";

import type { EditorService } from "../editor";
import type { IconSource } from "../../ui";
import type { Box } from "./align";

/**
 * Called synchronously after brush previews, before each 3D edit draw. Read current
 * poses from app.world. A world-space translation applies to a branch until a closer
 * offset (including zero) overrides it. Omitted offsets expire on the next draw.
 */
export type ViewportOffsets3D = (preview: {
  readonly app: App;
  readonly document: ResolvedDocument;
  readonly entities: ReadonlyMap<string, EntityId>;
  offset(id: string, x: number, y: number, z: number): void;
}) => void;

/** A world on the screen: that of the edit view, or a game that is paused. */
export interface ShownWorld {
  readonly editor: EditorService;
  readonly app: App;
  /** World units per screen pixel: multiply by it to draw something that keeps its size on screen. */
  readonly pixel: number;
  /** Ids of the selected entities that are in the world. */
  readonly selection: readonly string[];
}

/** The edit view, as tools and handles see it. All coordinates are world coordinates. */
export interface Viewport extends ShownWorld {
  /** Holds the compiled scene. It is never stepped, and brought to the document after each change: do not write to it. */
  readonly app: App;
  /** The runtime entity; undefined if it does not exist or the document has errors. Not valid after a change. */
  entity(id: string): EntityId | undefined;
  /**
   * Local to world; null for an entity without a transform. For something on a screen layer this is the place in
   * the world where the edit view shows it. `drawnLike` is the entity whose layer counts, e.g. for a parent.
   */
  matrix(id: string, drawnLike?: string): Readonly<Mat2d> | null;
  /** Layer-to-viewport projection for the entity's drawn space (`drawnLike` defaults to `id`). */
  projection?(id: string, drawnLike?: string): Readonly<Mat2d>;
  /** The corners around everything the entity shows, in order; null if it shows nothing. */
  corners(id: string): readonly Vec2[] | null;
  /** The frontmost entity there. */
  pick(x: number, y: number): string | null;
  /** It fills the level and lies under everything, like a floor. */
  isBackground(id: string): boolean;
  /** Whether a drag that begins there moves the selection. */
  isHeldAt(x: number, y: number): boolean;
  /** Where the entity is, for lining up with others; null if it is nowhere. */
  box(id: string): Box | null;
  /** What is in view besides these entities and what belongs to them. A prefab instance counts as one. */
  boxesBeside(ids: readonly string[]): readonly Box[];
  /** The nearest grid point while snapping is on, the same point otherwise. */
  snap(x: number, y: number): Vec2;
  /** Every length of the user's is a multiple of this: the grid, or what one pixel of the screen can tell apart. */
  readonly step: number;
  /** To the grid. */
  readonly snapping: boolean;
  /**
   * Shows fields beside what is dragged, with controls to type into once it is let go. Until the next press, or until
   * null takes them away, e.g. with the point that they are of. The keys then go to the canvas again.
   */
  showValues(tag: ValueTag | null): void;
  /** Drawn over everything else, e.g. by a gesture. Null takes it away. */
  overlay: ((draw: DebugDraw) => void) | null;
}

/** Fields of a component that are shown on the canvas. */
export interface FieldTag {
  readonly component: string;
  readonly fields: readonly [string] | readonly [string, string];
  /** Ids of the two numbers of a point, if the field is a list of points. */
  readonly items?: readonly [string, string];
  /** The point can be taken out of the list. */
  readonly removable?: boolean;
}

/** Fields of something else, e.g. of a point in a data file. */
export interface OwnTag {
  /** One or more `FieldRow` with `alone`. What it shows may have changed since the handle was pressed, or be gone. */
  readonly content: ReactComponent;
}

export type TagContent = FieldTag | OwnTag;

/** What is shown beside a handle. Typing a digit on the canvas goes into its first field. */
export type ValueTag = TagContent & {
  readonly entity: string;
  /** What it stands beside. */
  at(): Vec2 | null;
  /** The middle of a shape that it should not cover. Without it, it stands below. */
  readonly awayFrom?: Vec2;
};

export interface ViewportPointer extends Vec2 {
  readonly shift: boolean;
  readonly alt: boolean;
  /** Command on a Mac, Control elsewhere. Holding it turns all snapping off. */
  readonly mod: boolean;
  /** 2 for the second press of a double click. */
  readonly clicks: number;
}

/** What the pointer does from pressing to letting go. */
export interface Gesture {
  move(pointer: ViewportPointer): void;
  end(pointer: ViewportPointer): void;
  /** Escape was pressed or the pointer was lost: take everything back. */
  cancel(): void;
}

export interface ViewportInteraction {
  /** Called every frame. Lines are in world coordinates; their width is in pixels. */
  draw?(draw: DebugDraw): void;
  /** Return null to leave the press to the next one: other handles, the tool, then selecting. */
  press?(pointer: ViewportPointer): Gesture | null;
  /** The CSS cursor while nothing is pressed, or null. */
  hover?(pointer: ViewportPointer): string | null;
  /** The pointer is no longer over the viewport. */
  leave?(): void;
  dispose?(): void;
}

/** One of the tools in the bar of the viewport. Exactly one is active. */
export interface ViewportTool {
  readonly id: string;
  readonly title: string;
  readonly icon: IconSource;
  readonly shortcut?: string;
  /** Name of a component: the tool is only there while every selected entity has it. */
  readonly when?: string;
  /** Settings of the tool, at the end of the bar while it is active. */
  readonly options?: ReactComponent;
  create(viewport: Viewport): ViewportInteraction;
}

/** Active, with any tool, while every selected entity has the component: a collider's corners, a light's radius. */
export interface ViewportHandles {
  readonly component: string;
  /** Draws something that moves on its own, e.g. a particle preview, so the view keeps rendering every frame. */
  readonly animated?: true;
  create(viewport: Viewport): ViewportInteraction;
}

/** What render does not know about the size of entities with this component. */
export interface EntityBounds {
  readonly component: string;
  /**
   * In the entity's own space, in the place of what was drawn, e.g. because only a part of it is drawn. Null while
   * it shows nothing.
   */
  rect?(shown: ShownWorld, entity: EntityId): Rect | null;
  /** Whether there is something at this world point of its picture. Default everywhere. */
  hit?(shown: ShownWorld, entity: EntityId, x: number, y: number): boolean;
  /** For what fills the level: unless it is selected, dragging it selects with a rectangle instead of moving it. */
  readonly background?: true;
}

/** In world coordinates. */
export interface Outline {
  /** x0, y0, x1, y1, ... */
  readonly points: readonly number[];
  readonly closed: boolean;
}

/** Makes something visible that the game does not draw: a camera, a light's range, a collider. */
export interface EntityOutline {
  readonly component: string;
  /** Dashed, in a color of its own. Default is what belongs to the entity, like the range of a light. */
  readonly kind?: "collision";
  /** Drawn while the entity is selected. */
  outlines(shown: ShownWorld, entity: EntityId): readonly Outline[];
  /** Also drawn, thinner, while it is not selected. */
  readonly always?: true;
}
