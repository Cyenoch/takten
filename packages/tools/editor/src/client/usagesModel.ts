import { formatContentTarget, type ContentTarget } from "@takten/commands";
import type { CodeLocation } from "@takten/tools-host/lsp";

import { queryComponentReferences } from "./codeIntel";
import type { EditorService } from "./editor";
import { Store } from "./store";

export type UsagesState =
  | { readonly status: "closed" }
  | {
      readonly status: "loading";
      readonly kind: "component";
      readonly requestId: number;
      readonly revision: number;
      readonly label: string;
    }
  | {
      readonly status: "ready";
      readonly kind: "component";
      readonly requestId: number;
      readonly revision: number;
      readonly label: string;
      readonly locations: readonly CodeLocation[];
    }
  | {
      readonly status: "ready";
      readonly kind: "target";
      readonly requestId: number;
      readonly revision: number;
      readonly label: string;
      readonly target: ContentTarget;
    }
  | {
      readonly status: "ready";
      readonly kind: "column";
      readonly requestId: number;
      readonly revision: number;
      readonly label: string;
      readonly table: string;
      readonly column: string;
    }
  | {
      readonly status: "error";
      readonly kind: "component" | "target" | "column";
      readonly requestId: number;
      readonly revision: number;
      readonly label: string;
      readonly message: string;
    };

export type UsagesEvent =
  | { readonly type: "close" }
  | {
      readonly type: "open-component";
      readonly requestId: number;
      readonly revision: number;
      readonly label: string;
    }
  | {
      readonly type: "open-target";
      readonly requestId: number;
      readonly revision: number;
      readonly label: string;
      readonly target: ContentTarget;
    }
  | {
      readonly type: "open-column";
      readonly requestId: number;
      readonly revision: number;
      readonly label: string;
      readonly table: string;
      readonly column: string;
    }
  | {
      readonly type: "resolve-component";
      readonly requestId: number;
      readonly revision: number;
      readonly locations: readonly CodeLocation[];
    }
  | {
      readonly type: "reject";
      readonly requestId: number;
      readonly revision: number;
      readonly message: string;
    };

/** Pure state-machine transition rejecting stale async completions after close or newer requests. */
export function reduceUsagesState(state: UsagesState, event: UsagesEvent): UsagesState {
  switch (event.type) {
    case "close":
      return { status: "closed" };
    case "open-component":
      return {
        status: "loading",
        kind: "component",
        requestId: event.requestId,
        revision: event.revision,
        label: event.label,
      };
    case "open-target":
      return {
        status: "ready",
        kind: "target",
        requestId: event.requestId,
        revision: event.revision,
        label: event.label,
        target: event.target,
      };
    case "open-column":
      return {
        status: "ready",
        kind: "column",
        requestId: event.requestId,
        revision: event.revision,
        label: event.label,
        table: event.table,
        column: event.column,
      };
    case "resolve-component":
      if (
        state.status !== "loading" ||
        state.requestId !== event.requestId ||
        state.revision !== event.revision
      ) {
        return state;
      }
      return {
        status: "ready",
        kind: "component",
        requestId: state.requestId,
        revision: state.revision,
        label: state.label,
        locations: event.locations,
      };
    case "reject":
      if (
        state.status !== "loading" ||
        state.requestId !== event.requestId ||
        state.revision !== event.revision
      ) {
        return state;
      }
      return {
        status: "error",
        kind: state.kind,
        requestId: state.requestId,
        revision: state.revision,
        label: state.label,
        message: event.message,
      };
  }
}

export const usagesStore = new Store<UsagesState>({ status: "closed" });
let nextRequestId = 0;

export function nextUsagesRequestId(): number {
  return ++nextRequestId;
}

export function dispatchUsages(event: UsagesEvent): void {
  const next = reduceUsagesState(usagesStore.state, event);
  if (next !== usagesStore.state) usagesStore.set(next);
}

/** Opens the Find Usages dialog for a table row or message key (JSX-free so `.ts` services can call it). */
export function openTargetUsagesState(
  revision: number,
  target: ContentTarget,
  label?: string,
): void {
  dispatchUsages({
    type: "open-target",
    requestId: nextUsagesRequestId(),
    revision,
    label: label ?? formatContentTarget(target),
    target,
  });
}

/** Opens the Find Usages dialog for a table column's code usages. */
export function openColumnUsagesState(
  revision: number,
  table: string,
  column: string,
  label?: string,
): void {
  dispatchUsages({
    type: "open-column",
    requestId: nextUsagesRequestId(),
    revision,
    label: label ?? `${table}.${column}`,
    table,
    column,
  });
}

/** Opens the "Find Usages" dialog for a component and queries references from TS 7 LSP (JSX-free). */
export function showComponentUsages(editor: EditorService, component: string): void {
  const requestId = nextUsagesRequestId();
  const revision = editor.codeRefSnapshot.state.current?.revision ?? 0;
  dispatchUsages({ type: "open-component", requestId, revision, label: component });
  void queryComponentReferences(editor, component)
    .then((locations) => {
      dispatchUsages({ type: "resolve-component", requestId, revision, locations });
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      dispatchUsages({ type: "reject", requestId, revision, message });
      editor.report(error);
    });
}
