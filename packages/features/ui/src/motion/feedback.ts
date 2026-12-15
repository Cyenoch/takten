import { useUi } from "../create";
import type { NodeHandlers, UiNode } from "../node";
import { shake, type ShakeOptions } from "./effects";

export interface InputGuard {
  readonly isOpen: () => boolean;
}

/** Protects controls for `seconds` from the time this component mounts, measured in real UI time. */
export function createInputGuard(seconds: number): InputGuard {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(
      `[ui] input guard duration must be finite and nonnegative, got ${seconds}`,
    );
  }
  const ui = useUi();
  const opensAt = ui.time + seconds;
  return { isOpen: () => ui.time >= opensAt };
}

/** Spread onto a pressable. The guard is checked before the press starts, including before a drag. */
export function guardedPress(
  guard: InputGuard,
  onPress: () => void,
): Required<Pick<NodeHandlers, "canPress" | "onPress">> {
  return { canPress: guard.isOpen, onPress };
}

export interface RejectOptions extends ShakeOptions {
  /** Seconds before another rejection can shake or call its callback. */
  readonly cooldown: number;
}

/** Shares rejection feedback and its cooldown among targets in this component's UI. */
export function createRejector(
  { cooldown, ...motion }: RejectOptions,
  onReject?: () => void,
): (node: UiNode | undefined) => void {
  if (!Number.isFinite(cooldown) || cooldown < 0) {
    throw new RangeError(`[ui] rejection cooldown must be finite and nonnegative, got ${cooldown}`);
  }
  const ui = useUi();
  let readyAt = -Infinity;
  return (node) => {
    if (!node || node.disposed || ui.time < readyAt) return;
    readyAt = ui.time + cooldown;
    if (!ui.platform.getDisplay?.().reducedMotion) shake(node, motion);
    onReject?.();
  };
}
