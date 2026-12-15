import type { Observable } from "../store";
import { tryPromotePrefixToScope } from "./query";
import type {
  CommandDialogMode,
  CommandDialogState,
  CommandPage,
  CommandPageFrame,
  CommandPageKind,
  CommandPageStack,
  CommandRankContext,
  CommandScope,
  CommandScopeSource,
  RootCommandPage,
  SubCommandPage,
} from "./types";

const ROOT_PAGE: RootCommandPage = { kind: "root" };

export type CommandDialogAction =
  | { readonly type: "openCommand"; readonly scope?: CommandScope }
  | { readonly type: "openQuickOpen"; readonly query?: string }
  | { readonly type: "close" }
  | { readonly type: "setQuery"; readonly query: string }
  | { readonly type: "applyInput"; readonly raw: string }
  | { readonly type: "setScope"; readonly scope: CommandScope }
  | { readonly type: "pushPage"; readonly page: SubCommandPage }
  | { readonly type: "popPage" }
  | {
      readonly type: "setAddComponentTab";
      readonly sourceTab: "all" | "project" | "builtin";
    };

/** Returns the active top frame of an open dialog state. */
export function topCommandFrame(
  state: Extract<CommandDialogState, { readonly status: "open" }>,
): CommandPageFrame {
  return state.pages[state.pages.length - 1] ?? state.pages[0];
}

/** Returns the active page (or `{ kind: "root" }` when closed). */
export function currentCommandPage(state: CommandDialogState): CommandPage {
  return state.status === "open" ? topCommandFrame(state).page : ROOT_PAGE;
}

/** Returns the active query text stored in the top frame (or `""` when closed). */
export function currentCommandQuery(state: CommandDialogState): string {
  return state.status === "open" ? topCommandFrame(state).query : "";
}

/** Returns the root frame's `scopeSource` (`"tab"` or `"prefix"`), defaulting to `"tab"` when closed. */
export function currentCommandScopeSource(state: CommandDialogState): CommandScopeSource {
  return state.status === "open" ? state.pages[0].scopeSource : "tab";
}

/** Returns `"sub"` when an inline sub-page is active, otherwise `"root"`. */
export function currentCommandPageKind(state: CommandDialogState): CommandPageKind {
  return state.status === "open" && state.pages.length > 1 ? "sub" : "root";
}

/** Builds the canonical store-to-ranker context when open, or `null` when closed. */
export function toCommandRankContext(state: CommandDialogState): CommandRankContext | null {
  if (state.status !== "open") return null;
  return {
    query: currentCommandQuery(state),
    mode: state.mode,
    scope: state.scope,
    scopeSource: state.pages[0].scopeSource,
    pageKind: currentCommandPageKind(state),
  };
}

function replaceTopFrameQuery(pages: CommandPageStack, query: string): CommandPageStack {
  if (pages.length === 1) {
    const [root] = pages;
    return [{ page: root.page, query, scopeSource: root.scopeSource }];
  }
  const top = pages[pages.length - 1]!;
  return [...pages.slice(0, -1), { ...top, query }] as unknown as CommandPageStack;
}

/**
 * Pure state-machine reducer for `CommandDialogState`.
 * Guarantees illegal states (sub-pages while closed, empty page stacks, mismatched parallel
 * query arrays, or sub-page scope changes) are unrepresentable.
 */
export function reduceCommandDialogState(
  state: CommandDialogState,
  action: CommandDialogAction,
): CommandDialogState {
  switch (action.type) {
    case "openCommand":
      return {
        status: "open",
        mode: "command",
        scope: action.scope ?? "all",
        pages: [{ page: ROOT_PAGE, query: "", scopeSource: "tab" }],
      };

    case "openQuickOpen":
      return {
        status: "open",
        mode: "quickOpen",
        scope: "code",
        pages: [{ page: ROOT_PAGE, query: action.query ?? "", scopeSource: "tab" }],
      };

    case "close":
      return state.status === "closed" ? state : { status: "closed" };

    case "setQuery": {
      if (state.status !== "open") return state;
      if (topCommandFrame(state).query === action.query) return state;
      return {
        ...state,
        pages: replaceTopFrameQuery(state.pages, action.query),
      };
    }

    case "applyInput": {
      if (state.status !== "open") return state;
      if (state.pages.length === 1) {
        const [root] = state.pages;
        const promo = tryPromotePrefixToScope(
          action.raw,
          state.mode,
          state.scope,
          root.scopeSource,
        );
        if (promo.promoted) {
          return {
            status: "open",
            mode: promo.nextMode,
            scope: promo.nextScope,
            pages: [
              { page: ROOT_PAGE, query: promo.nextQuery, scopeSource: promo.nextScopeSource },
            ],
          };
        }
      }
      if (topCommandFrame(state).query === action.raw) return state;
      return {
        ...state,
        pages: replaceTopFrameQuery(state.pages, action.raw),
      };
    }

    case "setScope": {
      // Scope tabs exist only on the root page; ignore scope changes while inside a sub-page.
      if (state.status !== "open" || state.pages.length > 1) {
        return state;
      }
      const [root] = state.pages;
      if (state.scope === action.scope && root.scopeSource === "tab") {
        return state;
      }
      return {
        ...state,
        mode: state.mode === "quickOpen" && action.scope !== "code" ? "command" : state.mode,
        scope: action.scope,
        pages: [{ page: root.page, query: root.query, scopeSource: "tab" }],
      };
    }

    case "pushPage": {
      if (state.status !== "open") return state;
      const nextPages: CommandPageStack = [...state.pages, { page: action.page, query: "" }];
      return {
        ...state,
        pages: nextPages,
      };
    }

    case "popPage": {
      if (state.status !== "open" || state.pages.length <= 1) return state;
      const nextPages = state.pages.slice(0, -1) as unknown as CommandPageStack;
      return {
        ...state,
        pages: nextPages,
      };
    }

    case "setAddComponentTab": {
      if (state.status !== "open" || state.pages.length <= 1) return state;
      const top = state.pages[state.pages.length - 1]!;
      if (top.page.kind !== "add-component" || top.page.sourceTab === action.sourceTab) {
        return state;
      }
      const nextPages = [
        ...state.pages.slice(0, -1),
        {
          page: { ...top.page, sourceTab: action.sourceTab },
          query: top.query,
        },
      ] as unknown as CommandPageStack;
      return {
        ...state,
        pages: nextPages,
      };
    }
  }
}

export interface CommandDialogStore extends Observable<CommandDialogState> {
  open(mode: CommandDialogMode, scope?: CommandScope): void;
  openCommand(scope?: CommandScope): void;
  openQuickOpen(query?: string): void;
  toggleCommand(): void;
  toggleQuickOpen(): void;
  close(): void;
  setQuery(query: string): void;
  applyInput(raw: string): void;
  setScope(scope: CommandScope): void;
  pushPage(page: SubCommandPage): void;
  popPage(): void;
  setAddComponentTab(sourceTab: "all" | "project" | "builtin"): void;
  currentPage(): CommandPage;
  currentQuery(): string;
  currentScopeSource(): CommandScopeSource;
  currentPageKind(): CommandPageKind;
  rankContext(): CommandRankContext | null;
  /** Monotonic opening counter incremented on every open/close transition (M1 ownership guard). */
  openSeq(): number;
  /** Monotonic page-navigation counter incremented on every open, close, pushPage, or popPage. */
  pageSeq(): number;
}

/** Creates the single discriminated store unifying `Mod+K` command dialog and `Mod+P` quick open. */
export function createCommandDialogStore(
  initial: CommandDialogState = { status: "closed" },
): CommandDialogStore {
  let current: CommandDialogState = initial;
  let openSeqCount = initial.status === "open" ? 1 : 0;
  let pageSeqCount = initial.status === "open" ? 1 : 0;
  const listeners = new Set<() => void>();

  const dispatch = (action: CommandDialogAction): void => {
    const next = reduceCommandDialogState(current, action);
    if (next === current) return;
    if (
      action.type === "openCommand" ||
      action.type === "openQuickOpen" ||
      action.type === "close"
    ) {
      openSeqCount++;
      pageSeqCount++;
    } else if (action.type === "pushPage" || action.type === "popPage") {
      pageSeqCount++;
    }
    current = next;
    for (const listener of listeners) listener();
  };

  return {
    get state() {
      return current;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open(mode, scope) {
      if (mode === "quickOpen") {
        dispatch({ type: "openQuickOpen" });
      } else {
        dispatch({ type: "openCommand", scope });
      }
    },
    openCommand(scope) {
      dispatch({ type: "openCommand", scope });
    },
    openQuickOpen(query) {
      dispatch({ type: "openQuickOpen", query });
    },
    toggleCommand() {
      if (current.status === "open" && current.mode === "command") {
        dispatch({ type: "close" });
      } else {
        dispatch({ type: "openCommand" });
      }
    },
    toggleQuickOpen() {
      if (current.status === "open" && current.mode === "quickOpen") {
        dispatch({ type: "close" });
      } else {
        dispatch({ type: "openQuickOpen" });
      }
    },
    close() {
      dispatch({ type: "close" });
    },
    setQuery(query) {
      dispatch({ type: "setQuery", query });
    },
    applyInput(raw) {
      dispatch({ type: "applyInput", raw });
    },
    setScope(scope) {
      dispatch({ type: "setScope", scope });
    },
    pushPage(page) {
      dispatch({ type: "pushPage", page });
    },
    popPage() {
      dispatch({ type: "popPage" });
    },
    setAddComponentTab(sourceTab) {
      dispatch({ type: "setAddComponentTab", sourceTab });
    },
    currentPage() {
      return currentCommandPage(current);
    },
    currentQuery() {
      return currentCommandQuery(current);
    },
    currentScopeSource() {
      return currentCommandScopeSource(current);
    },
    currentPageKind() {
      return currentCommandPageKind(current);
    },
    rankContext() {
      return toCommandRankContext(current);
    },
    openSeq() {
      return openSeqCount;
    },
    pageSeq() {
      return pageSeqCount;
    },
  };
}
