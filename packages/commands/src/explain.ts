import {
  DocumentError,
  fieldWriteError,
  prefabFile,
  resolveWithSources,
  textOf,
  type FieldLocation,
  type FieldTrace,
} from "@takten/scene";
import { CommandError } from "./errors";
import { locate } from "./locate";
import type { EditSession } from "./session";

type Action = "component.set" | "override.revert" | "override.apply" | "prefab.makeLocal";
export interface FieldExplanation extends FieldTrace {
  readonly state: "local" | "inherited" | "overridden" | "read-only";
  readonly actions: readonly Action[];
  readonly shared?: FieldLocation;
  readonly makeLocal?: { readonly file: string; readonly entity: string };
  readonly reasons: Partial<Record<Action, string>>;
}

export function explainField(session: EditSession, location: FieldLocation): FieldExplanation {
  const { file, component, field } = location;
  let trace: FieldTrace;
  try {
    trace = resolveWithSources(session.documents, session.registry, file).field(
      location.entity,
      component,
      field,
      location.domain,
    );
  } catch (error) {
    if (!(error instanceof DocumentError)) throw error;
    throw new CommandError({
      code: "INVALID_DOCUMENT",
      message: error.message,
      issues: error.issues,
    });
  }
  const { entity } = trace;
  const doc = session.documents.get(file)!;
  const at = locate(doc, entity);
  const type = session.registry.get(component)!;
  const blocked = fieldWriteError(type, field, "source");
  const actions: Action[] = [];
  const reasons: Partial<Record<Action, string>> = {};
  if (blocked || !at) {
    reasons["component.set"] = blocked ?? "No source mapping for this entity";
    return { ...trace, state: "read-only", actions, reasons };
  }
  actions.push("component.set");
  if (at.kind === "own" || trace.inherited === undefined)
    return { ...trace, state: "local", actions, reasons };
  const domain = trace.domain ? { domain: trace.domain } : {};
  const shared = { ...domain, file: prefabFile(at.prefab), entity: at.key, component, field };
  const last = trace.sources.at(-1);
  const overridden = last && last.kind !== "default" && last.file === file;
  function available(name: Action, input: unknown) {
    try {
      session.prepareRun(name, input, "agent:inspect");
      actions.push(name);
      return true;
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      reasons[name] = error.message;
      return false;
    }
  }
  if (overridden) {
    const input = { file, entity, component, field, ...domain };
    available("override.revert", input);
    available("override.apply", input);
  }
  const instance = { file, entity: entity.split("/")[0]! };
  const local = textOf(doc, "base") === undefined && available("prefab.makeLocal", instance);
  return {
    ...trace,
    state: overridden ? "overridden" : "inherited",
    actions,
    shared,
    reasons,
    ...(local && { makeLocal: instance }),
  };
}
