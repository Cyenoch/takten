import type { UiNode } from "./node";
import type { Slot } from "./mount";

/** Symbol tag identifying deferred JSX element descriptors without allocating reactive owners. */
export const JSX_TAG: unique symbol = Symbol("takten.ui.jsx");

export interface JsxElement {
  readonly [JSX_TAG]: (props: never) => UiChild;
  readonly props: Record<string, unknown>;
}

/** Children that manage their own place among their siblings, such as `For`. */
export interface Region {
  mountInto(slot: Slot): void;
}

/** A function is a binding: its result replaces the previous one whenever a signal it read changes. */
export type UiChild =
  | UiNode
  | Region
  | JsxElement
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly UiChild[]
  | (() => UiChild);

/** Runs when its content is needed, so nothing exists before that, and in the surroundings it is given. */
export type Content = () => UiChild;

export const isJsxElement = (child: unknown): child is JsxElement =>
  child !== null && typeof child === "object" && JSX_TAG in child;
export const isRegion = (child: object): child is Region => "mountInto" in child;
