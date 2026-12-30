import type { App } from "@takten/core";

export interface ActionVolume2D {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}
export interface ActionContact2D {
  readonly actor: string;
  readonly target: string;
  readonly amount: number;
  readonly occurrence: string;
}
export interface ActionGeometry2D {
  readonly colliders?: readonly ActionVolume2D[];
  readonly damage?: readonly ActionVolume2D[];
  readonly canCancel?: boolean;
}
export interface ActionResult2D {
  readonly animationStep?: number;
  readonly pose?: string;
  readonly cancel?: "accepted" | "rejected";
  readonly contacts?: readonly ActionContact2D[];
  readonly motion?: readonly { id: string; x: number; y: number }[];
  readonly knockback?: { x: number; y: number };
  readonly stopSteps?: number;
  readonly events?: readonly string[];
  readonly camera?: readonly string[];
  readonly audio?: readonly string[];
}
export interface ActionSubject2D {
  readonly actor: string;
  readonly target: string;
  readonly scene: string;
  readonly seed: number;
}
export interface ActionInput2D {
  readonly step: number;
  readonly action: string;
}
export interface ActionTrial2D {
  readonly title: string;
  readonly actors: readonly string[];
  readonly targets: readonly string[];
  readonly scenes: readonly string[];
  readonly actions: readonly string[];
  readonly inputs: readonly ActionInput2D[];
  assets?(subject: ActionSubject2D): readonly string[];
  /** Called by Play once before the initial snapshot. Leave simulation state in the World. */
  open(
    app: App,
    subject: ActionSubject2D,
  ): {
    /** After game input processing and before contact resolution. */
    prepare(step: number, action: string | undefined): ActionGeometry2D;
    /** Read committed state and copied step events. */
    observe(step: number, previous?: ActionResult2D): ActionResult2D;
    /** A presentation frame, including a paused or sought pose. */
    present?(sample: ActionResult2D | undefined): void;
  };
}
