import {
  enumField,
  fixedArray,
  type FixedArrayView,
  type ReadonlyFixedArrayView,
} from "@takten/ecs";
import { indexStory, type OpenPage } from "./compile";
import type { Gate, Requirement, Step } from "./definition";

export type { Choice, Gate, Line, Page, Requirement, Step } from "./definition";
export type { OpenPage } from "./compile";
export { defineStep, ended } from "./definition";

export interface ReadonlyStoryState {
  readonly storyResults: ReadonlyFixedArrayView<string>;
  readonly storyPage: string;
}

export interface StoryState extends ReadonlyStoryState {
  readonly storyResults: FixedArrayView<string>;
  storyPage: string;
}

export interface StoryAccess<A extends string, R> {
  /** Consult the active scene, actor and location at the moment of interaction. */
  readonly at: (anchor: A) => boolean;
  readonly test: (condition: R) => boolean;
}

export interface StoryContext<A extends string, R, E> extends StoryAccess<A, R> {
  /** Settle the entire transaction, or return a reason without spending or granting anything. */
  readonly apply: (action: E) => string | undefined;
}

export type Resolution =
  | { readonly kind: "stale" | "advanced" | "closed" }
  | { readonly kind: "declined"; readonly reason: string }
  | { readonly kind: "completed"; readonly id: string; readonly outcome: string };

/**
 * Compile authored data once. Progress lives in the supplied ECS cursor. Issue
 * choices from simulation input, passing the page key and original choice index.
 */
export function compileStory<A extends string, R, E>(
  anchors: Readonly<Record<string, unknown>>,
  definitions: readonly Step<A, R, E>[],
) {
  const { pages, byAnchor, byId, indices, results } = indexStory(anchors, definitions);
  const fields = {
    storyResults: fixedArray(enumField(["pending", ...results]), indices.size),
    storyPage: enumField(["closed", ...[...pages.keys()].sort()]),
  };

  function outcome(state: ReadonlyStoryState, id: string) {
    const index = indices.get(id);
    if (index === undefined) throw new Error("[story] unknown step " + id);
    const value = state.storyResults.get(index);
    return value === "pending" ? undefined : value.slice(id.length + 1);
  }

  function satisfies(state: ReadonlyStoryState, required: Requirement) {
    const value = outcome(state, required.id);
    return value !== undefined && (required.outcome === undefined || value === required.outcome);
  }

  function missing(state: ReadonlyStoryState, id: string) {
    const step = byId.get(id);
    if (!step) throw new Error("[story] unknown step " + id);
    return step.after?.filter((r) => !satisfies(state, r)) ?? [];
  }

  function allows(
    state: ReadonlyStoryState,
    gate: Gate<R>,
    access: Pick<StoryAccess<A, R>, "test">,
  ) {
    if (gate.after) for (const r of gate.after) if (!satisfies(state, r)) return false;
    return gate.when === undefined || access.test(gate.when);
  }

  function available(
    state: ReadonlyStoryState,
    step: Step<A, R, E>,
    access: Pick<StoryAccess<A, R>, "test">,
  ) {
    return outcome(state, step.id) === undefined && allows(state, step, access);
  }

  function at(anchor: A): readonly Step<A, R, E>[] {
    return byAnchor.get(anchor) ?? [];
  }

  function open(state: StoryState, id: string, anchor: A, access: StoryAccess<A, R>) {
    const step = byId.get(id);
    if (
      state.storyPage !== "closed" ||
      !step ||
      !step.at.includes(anchor) ||
      !available(state, step, access) ||
      !access.at(anchor)
    )
      return false;
    state.storyPage = id + "/start/" + anchor;
    return true;
  }

  function current(state: ReadonlyStoryState): OpenPage<A, R, E> | undefined {
    return pages.get(state.storyPage);
  }

  function close(state: StoryState) {
    state.storyPage = "closed";
  }

  function choose(
    state: StoryState,
    key: string,
    index: number,
    context: StoryContext<A, R, E>,
  ): Resolution {
    const opened = current(state);
    if (!opened || key !== opened.key || !Number.isInteger(index)) return { kind: "stale" };
    const { anchor, step, page } = opened;
    const option = page.choices[index];
    if (!option || !allows(state, option, context)) return { kind: "stale" };
    // An exit is safe even when the actor or the world has moved on.
    if (option.leave) {
      close(state);
      return { kind: "closed" };
    }
    if (!available(state, step, context) || !context.at(anchor)) return { kind: "stale" };
    if (option.next !== undefined) {
      state.storyPage = step.id + "/" + option.next + "/" + anchor;
      return { kind: "advanced" };
    }
    if (option.action !== undefined) {
      const reason = context.apply(option.action);
      if (reason !== undefined) return { kind: "declined", reason };
    }
    state.storyResults.set(indices.get(step.id)!, step.id + "/" + option.end);
    close(state);
    return { kind: "completed", id: step.id, outcome: option.end };
  }

  return {
    fields,
    steps: definitions,
    at,
    available,
    allows,
    missing,
    outcome,
    open,
    current,
    close,
    choose,
  };
}
