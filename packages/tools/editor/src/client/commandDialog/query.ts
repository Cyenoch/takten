import type {
  CommandDialogMode,
  CommandPageKind,
  CommandPrefixChar,
  CommandScope,
  CommandScopeSource,
} from "./types";

export interface CommandScopeMeta {
  readonly id: CommandScope;
  readonly label: string;
  readonly prefix?: CommandPrefixChar;
}

export const COMMAND_SCOPES: readonly CommandScopeMeta[] = [
  { id: "all", label: "All" },
  { id: "commands", label: "Commands & Panels", prefix: ">" },
  { id: "scenes", label: "Scenes & Prefabs", prefix: "/" },
  { id: "entities", label: "Entities", prefix: "@" },
  { id: "assets", label: "Assets", prefix: "#" },
  { id: "code", label: "Code" },
  { id: "data", label: "Data & Problems", prefix: "!" },
];

export type CommandPrefixScope = Exclude<CommandScope, "all" | "code">;

const COMMAND_PREFIX_TO_SCOPE: Readonly<Record<CommandPrefixChar, CommandPrefixScope>> = {
  ">": "commands",
  "/": "scenes",
  "@": "entities",
  "#": "assets",
  "!": "data",
};

const LINE_COL_RE = /^(.*?):(\d+)(?::(\d+))?$/;

export type ParsedCommandQuery =
  | {
      readonly kind: "standard";
      readonly raw: string;
      readonly fuzzyQuery: string;
      readonly effectiveScope: CommandScope;
      readonly prefixScope: CommandPrefixScope | null;
      readonly prefixChar: CommandPrefixChar | null;
      readonly line?: number;
      readonly column?: number;
    }
  | {
      readonly kind: "doc-symbol";
      readonly raw: string;
      readonly fuzzyQuery: string;
      readonly effectiveScope: "code";
      readonly prefixChar: "@";
    }
  | {
      readonly kind: "workspace-symbol";
      readonly raw: string;
      readonly fuzzyQuery: string;
      readonly effectiveScope: "code";
      readonly prefixChar: "#";
    };

function isPrefixChar(ch: string | undefined): ch is CommandPrefixChar {
  return ch === ">" || ch === "/" || ch === "@" || ch === "#" || ch === "!";
}

function parseLineCol(text: string): {
  readonly pathQuery: string;
  readonly line?: number;
  readonly column?: number;
} {
  const trimmed = text.trim();
  const match = LINE_COL_RE.exec(trimmed);
  if (!match) return { pathQuery: trimmed };
  const [, pathPart = "", lineStr = "1", colStr] = match;
  const line = Math.max(1, Number(lineStr));
  const column = colStr ? Math.max(1, Number(colStr)) : 1;
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column)) {
    return { pathQuery: trimmed };
  }
  return { pathQuery: pathPart.trim(), line, column };
}

/** Returns the scope mapped to a leading prefix in `command` mode, or `null` if none. */
export function scopeForPrefix(prefix: string): CommandPrefixScope | null {
  return isPrefixChar(prefix) ? COMMAND_PREFIX_TO_SCOPE[prefix] : null;
}

export interface ParseCommandQueryOptions {
  readonly scopeSource?: CommandScopeSource;
  readonly allowPrefix?: boolean;
  readonly pageKind?: CommandPageKind;
}

/**
 * Parses dialog input in both `command` (`Mod+K`) and `quickOpen` (`Mod+P`) modes.
 * Preserves `Mod+P` `@` doc-symbol, `#` workspace-symbol, `path:line:col`, and `>` command promotion
 * on root pages. When `pageKind === "sub"`, treats input strictly as literal search text.
 */
export function parseCommandQuery(
  raw: string,
  mode: CommandDialogMode,
  activeScope: CommandScope,
  options: ParseCommandQueryOptions = {},
): ParsedCommandQuery {
  if (options.pageKind === "sub") {
    return {
      kind: "standard",
      raw,
      fuzzyQuery: raw.trim(),
      effectiveScope: activeScope,
      prefixScope: null,
      prefixChar: null,
    };
  }

  const trimmedStart = raw.trimStart();
  const first = trimmedStart[0];
  const allowPrefix = options.allowPrefix ?? (options.scopeSource ?? "tab") === "tab";

  if (mode === "quickOpen") {
    if (allowPrefix && first === ">") {
      return {
        kind: "standard",
        raw,
        fuzzyQuery: trimmedStart.slice(1).trim(),
        effectiveScope: "commands",
        prefixScope: "commands",
        prefixChar: ">",
      };
    }
    if (first === "@") {
      return {
        kind: "doc-symbol",
        raw,
        fuzzyQuery: trimmedStart.slice(1).trim(),
        effectiveScope: "code",
        prefixChar: "@",
      };
    }
    if (first === "#") {
      return {
        kind: "workspace-symbol",
        raw,
        fuzzyQuery: trimmedStart.slice(1).trim(),
        effectiveScope: "code",
        prefixChar: "#",
      };
    }
    const { pathQuery, line, column } = parseLineCol(trimmedStart);
    return {
      kind: "standard",
      raw,
      fuzzyQuery: pathQuery,
      effectiveScope: "code",
      prefixScope: null,
      prefixChar: null,
      ...(line !== undefined && { line }),
      ...(column !== undefined && { column }),
    };
  }

  if (allowPrefix && isPrefixChar(first)) {
    const scope = COMMAND_PREFIX_TO_SCOPE[first];
    return {
      kind: "standard",
      raw,
      fuzzyQuery: trimmedStart.slice(1).trim(),
      effectiveScope: scope,
      prefixScope: scope,
      prefixChar: first,
    };
  }

  if (activeScope === "code" || activeScope === "all") {
    const { pathQuery, line, column } = parseLineCol(trimmedStart);
    return {
      kind: "standard",
      raw,
      fuzzyQuery: pathQuery,
      effectiveScope: activeScope,
      prefixScope: null,
      prefixChar: null,
      ...(line !== undefined && { line }),
      ...(column !== undefined && { column }),
    };
  }

  return {
    kind: "standard",
    raw,
    fuzzyQuery: trimmedStart.trim(),
    effectiveScope: activeScope,
    prefixScope: null,
    prefixChar: null,
  };
}

export interface PrefixPromotionResult {
  readonly promoted: boolean;
  readonly nextMode: CommandDialogMode;
  readonly nextScope: CommandScope;
  readonly nextScopeSource: CommandScopeSource;
  readonly nextQuery: string;
}

/**
 * Checks whether typing a leading prefix character on the root page should promote
 * into a scope chip (promoting `quickOpen` + `>` atomically into `command` mode) and strip the prefix.
 * Only consumes prefixes when `scopeSource === "tab"`.
 */
export function tryPromotePrefixToScope(
  raw: string,
  mode: CommandDialogMode,
  activeScope: CommandScope,
  scopeSource: CommandScopeSource = "tab",
): PrefixPromotionResult {
  if (scopeSource !== "tab") {
    return {
      promoted: false,
      nextMode: mode,
      nextScope: activeScope,
      nextScopeSource: scopeSource,
      nextQuery: raw,
    };
  }

  const trimmedStart = raw.trimStart();
  const first = trimmedStart[0];
  if (mode === "quickOpen") {
    if (first === ">") {
      return {
        promoted: true,
        nextMode: "command",
        nextScope: "commands",
        nextScopeSource: "prefix",
        nextQuery: trimmedStart.slice(1).trimStart(),
      };
    }
    return {
      promoted: false,
      nextMode: mode,
      nextScope: activeScope,
      nextScopeSource: scopeSource,
      nextQuery: raw,
    };
  }

  if (isPrefixChar(first)) {
    return {
      promoted: true,
      nextMode: "command",
      nextScope: COMMAND_PREFIX_TO_SCOPE[first],
      nextScopeSource: "prefix",
      nextQuery: trimmedStart.slice(1).trimStart(),
    };
  }
  return {
    promoted: false,
    nextMode: mode,
    nextScope: activeScope,
    nextScopeSource: scopeSource,
    nextQuery: raw,
  };
}
