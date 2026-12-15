import { bindBox, type BoxProps } from "../box";
import { Show, portal } from "../control";
import { createNode, useUi } from "../create";
import type { Content, UiChild } from "../element";
import { mountChildren } from "../mount";
import type { FocusShortcuts } from "../focus";
import type { UiNode } from "../node";
import { onCleanup, type Reactive } from "@takten/signals";

export interface FocusScopeProps extends BoxProps {
  /** Going past the last item leads back to the first. Default: the UI's `wrapFocus`. */
  readonly wrapFocus?: boolean;
  /** Initial scoped shortcuts for keyboard/gamepad navigation while this scope is active. */
  readonly shortcuts?: FocusShortcuts;
}

/**
 * A menu: while it exists, keyboard and gamepad belong to it and not to the game. The newest scope wins; when
 * it closes, the focus returns to where it was. `onBack` gets Escape and the gamepad's back button.
 */
export function FocusScope(props: FocusScopeProps, content?: Content | UiChild): UiNode {
  const { wrapFocus, shortcuts, children, ref, ...box } = props;
  const node = createNode("FocusScope");
  bindBox(node, box);
  onCleanup(node.ui.focus.openScope(node, wrapFocus, shortcuts));
  const body = content ?? children;
  mountChildren(node, typeof body === "function" ? body() : body);
  ref?.(node);
  return node;
}

/** Shows its content above the whole interface while `open`. */
export function Overlay(open: Reactive<boolean>, content: Content): UiChild {
  portal(useUi().overlays, Show(open, content));
  return undefined;
}
