import type { Vec2 } from "@takten/math";
import type { Drag } from "@takten/session/client";
import { Debouncer } from "@tanstack/react-pacer";

import { showTransform } from "./gestures";
import { moveCommands, transformStarts, type TransformStart } from "./transform";
import type { Viewport } from "./types";

const DIRECTIONS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** Milliseconds after which another press is another step in the history. */
const PAUSE = 400;

interface Move {
  by: Vec2;
  /** Null until everything before it is done, e.g. an undo: only then it is known what moves, and from where. */
  starts: readonly TransformStart[] | null;
  readonly ready: Promise<void>;
  readonly drag: Drag;
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

const idsOf = (starts: readonly TransformStart[]) => starts.map(({ id }) => id).join(" ");

/** Moves the selection with the arrow keys. Presses that follow each other closely are one step in the history. */
export class Nudge {
  private move: Move | null = null;
  private readonly keys = new Set<string>();
  private readonly pause = new Debouncer(() => this.end(), { wait: PAUSE });

  constructor(private readonly viewport: Viewport) {}

  /** False if the key is none of them, or nothing can be moved. */
  press({ key, shiftKey }: KeyboardEvent): boolean {
    const direction = DIRECTIONS[key];
    if (!direction) return false;
    const now = transformStarts(this.viewport, ["x", "y"]);
    if (now.length === 0) return false;
    if (this.move?.starts && idsOf(this.move.starts) !== idsOf(now)) this.end();
    this.pause.cancel();
    this.keys.add(key);
    this.move ??= this.begin();
    const { by } = this.move;
    const step = shiftKey ? this.viewport.editor.viewport.state.gridSize : 1;
    this.move.by = { x: by.x + direction[0] * step, y: by.y + direction[1] * step };
    this.update(this.move);
    return true;
  }

  release(key: string): void {
    if (!this.keys.delete(key) || this.keys.size > 0) return;
    this.pause.maybeExecute();
  }

  end(): void {
    const move = this.finish();
    if (move) void move.ready.then(() => this.viewport.editor.commit(move.drag));
  }

  /** False if there was nothing to take back. */
  cancel(): boolean {
    const move = this.finish();
    if (move) void move.ready.then(() => this.viewport.editor.attempt(move.drag.bail()));
    return move !== null;
  }

  private begin(): Move {
    const { editor } = this.viewport;
    const before = editor.connection.settled();
    const move: Move = {
      by: { x: 0, y: 0 },
      starts: null,
      ready: before.then(nextFrame).then(() => {
        move.starts = transformStarts(this.viewport, ["x", "y"]);
        this.update(move);
      }),
      // Made now, so that whatever comes next waits for its end.
      drag: editor.drag("viewport.move"),
    };
    return move;
  }

  private update({ starts, by, drag }: Move): void {
    if (!starts || starts.length === 0) return;
    drag.update(moveCommands(this.viewport.editor, starts, by));
    showTransform(this.viewport, starts, "x", "y");
  }

  private finish(): Move | null {
    const { move } = this;
    this.pause.cancel();
    this.keys.clear();
    this.move = null;
    return move;
  }
}
