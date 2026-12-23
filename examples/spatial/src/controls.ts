import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import type { PlatformInput } from "@takten/platform";
import { Render, viewAt, type SpatialPick } from "@takten/render";

import { choice, Hunt, restart, stones } from "./rules";

export function controls(app: App, input: PlatformInput) {
  const render = app.get(Render);
  const world = app.world;
  const foxes = world.query(Hunt);
  let intent = 0;
  let pending: (() => void) | undefined;
  const targets = new Map<EntityId, number>();
  const live = () => app.executionPhase === "playing" && app.stepHookEnabled("input.sample");
  const cancel = () => {
    intent++;
    pending = undefined;
  };
  app.onExecutionPhaseChange(cancel);
  app.onTimelineSeek(cancel);
  app.onDispose(cancel);

  function select(command: number | Promise<SpatialPick>) {
    if (!live() || !foxes.count()) return;
    cancel();
    const ticket = intent;
    const epoch = app.timelineEpoch;
    const restored = world.restoreCount;
    const fox = foxes.first();
    const valid = () =>
      live() &&
      ticket === intent &&
      epoch === app.timelineEpoch &&
      restored === world.restoreCount &&
      world.isAlive(fox) &&
      world.has(fox, Hunt);
    if (typeof command === "number") {
      pending = () => {
        if (valid()) choice.send(world, command);
      };
      return;
    }
    const round = world.getField(fox, Hunt, "score");
    void command.then((result) => {
      if (!valid() || result.kind !== "hit" || result.world !== app.presentation) return;
      pending = () => {
        const stone = targets.get(result.entity);
        if (
          valid() &&
          stone &&
          result.world.isAlive(result.entity) &&
          world.getField(fox, Hunt, "score") === round
        )
          choice.send(world, stone);
      };
    });
  }

  app.onDispose(
    input.onEvent((event) => {
      if (!live()) return;
      if (event.type === "keydown") {
        if (event.code === "KeyR") select(restart);
        const key = stones.findIndex((_, i) => event.code === "Digit" + (i + 1));
        if (key >= 0) select(key + 1);
      } else if (event.type === "pointerdown" && event.buttons & 1) {
        const { x, y } = event;
        const view = viewAt(render.displayedViews, x, y, 0);
        if (view?.kind === "3d" && render.spatial.kind === "rendered") {
          select(render.spatial.pick(view, x, y));
        }
      }
    }),
  );

  return {
    targets,
    select,
    sample() {
      pending?.();
      pending = undefined;
    },
    leave() {
      cancel();
      targets.clear();
    },
  };
}

export type Controls = ReturnType<typeof controls>;
