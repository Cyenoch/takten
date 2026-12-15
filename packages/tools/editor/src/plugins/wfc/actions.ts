import type { Action } from "../../client/editor";
import { t } from "../../client/messages";
import type { Generator } from "./generator";

/** What the panel's buttons and the shortcuts both run. */
export interface WfcActions {
  /** Makes results for the region, or other ones. */
  readonly generate: Action;
  /** Writes the chosen result into the layer; null for a project without `tilemap.paint`. */
  readonly apply: Action | null;
}

export function wfcActions(
  generator: Pick<Generator, "path" | "region" | "result" | "runState" | "start" | "apply">,
  /** `tool`: of the generator, which the shortcuts belong to. `canApply`: whether the project has `tilemap.paint`. */
  { tool, canApply }: { readonly tool: string; readonly canApply: boolean },
): WfcActions {
  const words = t.wfc;
  const generate: Action = {
    id: "wfc.generate",
    title: () => (generator.runState === "made" ? words.more : words.generate),
    shortcut: "Shift+Enter",
    tool,
    blocked: () => {
      if (generator.path === null) return words.noRules;
      if (generator.region === null) return words.empty;
      return generator.runState === "running" ? words.running : null;
    },
    run: () => generator.start(),
  };
  const apply: Action = {
    id: "wfc.apply",
    title: words.apply,
    shortcut: "Enter",
    tool,
    blocked: () => (generator.result ? null : words.nothingMade),
    run: () => generator.apply(),
  };
  return { generate, apply: canApply ? apply : null };
}
