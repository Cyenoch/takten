import type {
  CodeComponentInfo,
  CodeDiagnostic,
  CodeHover,
  CodeLocation,
  CodeSymbol,
  LspStatus,
  TsCodeRefSnapshot,
} from "@takten/tools-host/lsp";
import { wsAuthProtocols } from "@takten/tools-host/wsAuth";
import { useEffect, useState } from "react";

import { LSP_SESSION_HEADER } from "../contentTypes";
import type { LspMessage } from "../lspRoutes";
import type { EditorService } from "./editor";
import { Store } from "./store";

export { LSP_SESSION_HEADER };

export interface CodeDiagnosticsState {
  readonly diagnostics: readonly CodeDiagnostic[];
  readonly status: LspStatus;
  readonly reason: string | null;
}

/** Live TypeScript diagnostics and language server status pushed from the project's TS 7 LSP. */
export const codeDiagnostics = new Store<CodeDiagnosticsState>({
  diagnostics: [],
  status: "starting",
  reason: null,
});

/** Returns true when `candidate` is at least as fresh as `current` across `(epoch, revision, publicationSeq)`. */
export function isCodeRefSnapshotAtLeastCurrent(
  candidate: TsCodeRefSnapshot,
  current: TsCodeRefSnapshot | null,
): boolean {
  if (current === null) return true;
  if (candidate.epoch !== current.epoch) return candidate.epoch > current.epoch;
  if (candidate.revision !== current.revision) return candidate.revision > current.revision;
  if (candidate.publicationSeq !== undefined && current.publicationSeq !== undefined) {
    return candidate.publicationSeq >= current.publicationSeq;
  }
  if (current.status !== "stale" && candidate.status === "stale") return false;
  return true;
}

/** Picks the newer of two `TsCodeRefSnapshot` values using monotonic `(epoch, revision, publicationSeq)` ordering. */
export function pickLatestCodeRefSnapshot(
  a: TsCodeRefSnapshot | null,
  b: TsCodeRefSnapshot | null,
): TsCodeRefSnapshot | null {
  if (a === null) return b;
  if (b === null) return a;
  return isCodeRefSnapshotAtLeastCurrent(b, a) ? b : a;
}

class CodeReferenceStore extends Store<{ readonly snapshot: TsCodeRefSnapshot | null }> {
  override set(change: Partial<{ readonly snapshot: TsCodeRefSnapshot | null }>): void {
    const next = change.snapshot;
    if (next === undefined || next === null) {
      super.set(change);
      return;
    }
    if (!isCodeRefSnapshotAtLeastCurrent(next, this.state.snapshot)) {
      return;
    }
    super.set({ snapshot: next });
  }
}

/** Live TypeScript code-reference snapshot pushed over `/_editor/lsp` or HTTP resync. */
export const liveCodeReferences: Store<{ readonly snapshot: TsCodeRefSnapshot | null }> =
  new CodeReferenceStore({
    snapshot: null,
  });

/**
 * Shared client ingestion boundary for both WebSocket `code_ref_scan` frames and HTTP
 * `/api/content/references/resync` responses, rejecting older snapshots across transports.
 */
export function publishCodeRefSnapshot(
  snapshot: TsCodeRefSnapshot,
  target?: { readonly codeRefSnapshot: Store<{ readonly current: TsCodeRefSnapshot | null }> },
): TsCodeRefSnapshot {
  const current = pickLatestCodeRefSnapshot(
    target?.codeRefSnapshot.state.current ?? null,
    liveCodeReferences.state.snapshot,
  );
  if (!isCodeRefSnapshotAtLeastCurrent(snapshot, current)) {
    return current!;
  }
  liveCodeReferences.set({ snapshot });
  if (target) {
    target.codeRefSnapshot.set({ current: snapshot });
  }
  return snapshot;
}

const LSP_WS_PROTOCOL = "engine-lsp";

/** Builds the `/_editor/lsp` WebSocket URL without putting credentials in the query string. */
export function lspWebSocketUrl(baseHref: string = location.href): URL {
  return new URL("/_editor/lsp", baseHref.replace("http", "ws"));
}

/** Subprotocol list carrying the editor token out of the URL; server echoes only `engine-lsp`. */
export function lspWebSocketProtocols(token: string): [string, string] {
  return wsAuthProtocols(LSP_WS_PROTOCOL, token);
}

/** Connects to `/_editor/lsp` with the session token and keeps `codeDiagnostics` synced with live TS 7 diagnostics. */
export function followCodeDiagnostics(token: string): () => void {
  let closed = false;
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const url = lspWebSocketUrl();
  const protocols = lspWebSocketProtocols(token);
  const connect = () => {
    if (closed) return;
    const ws = new WebSocket(url, protocols);
    socket = ws;
    ws.onmessage = ({ data }) => {
      if (closed || socket !== ws) return;
      const message = JSON.parse(data as string) as LspMessage;
      codeDiagnostics.set({
        ...(Array.isArray(message.diagnostics) ? { diagnostics: message.diagnostics } : {}),
        ...(message.status
          ? { status: message.status === "restarting" ? "unavailable" : message.status }
          : {}),
        reason: message.reason ?? null,
      });
      if (message.codeReferences) {
        publishCodeRefSnapshot(message.codeReferences);
      }
    };
    ws.onclose = () => {
      if (closed || socket !== ws) return;
      socket = null;
      timer = setTimeout(connect, 1000);
    };
  };
  const stop = () => {
    if (closed) return;
    closed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    socket?.close();
    socket = null;
  };
  connect();
  return stop;
}

type InternalCodeOpener = (location: {
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
}) => Promise<void> | void;

let internalCodeOpener: InternalCodeOpener | null = null;

/** Registers the built-in code workspace handler for `openCodeLocation`. */
export function registerInternalCodeOpener(opener: InternalCodeOpener): () => void {
  internalCodeOpener = opener;
  return () => {
    if (internalCodeOpener === opener) internalCodeOpener = null;
  };
}

/**
 * Opens a source file at `file:line:column`: defaults to the built-in code workspace when registered,
 * or launches the user's external code editor (`/_editor/open`) when `options.external` is true.
 */
export function openCodeLocation(
  editor: EditorService,
  location: { readonly file: string; readonly line?: number; readonly column?: number },
  options?: { readonly external?: boolean },
): void {
  if (!options?.external && internalCodeOpener !== null) {
    void editor.attempt(Promise.resolve(internalCodeOpener(location)));
    return;
  }
  void editor.attempt(
    editor.service.post("/_editor/open", {
      file: location.file,
      ...(location.line !== undefined && { line: location.line }),
      ...(location.column !== undefined && { column: location.column }),
    }),
  );
}

export async function queryWorkspaceSymbols(
  editor: EditorService,
  query: string,
): Promise<readonly CodeSymbol[]> {
  const result = (await editor.service.post("/_editor/lsp/symbols", { query })) as {
    readonly symbols?: readonly CodeSymbol[];
  };
  return result.symbols ?? [];
}

export async function queryComponentReferences(
  editor: EditorService,
  component: string,
): Promise<readonly CodeLocation[]> {
  const result = (await editor.service.post("/_editor/lsp/references", { component })) as {
    readonly locations?: readonly CodeLocation[];
  };
  return result.locations ?? [];
}

const componentCache = new Map<string, CodeComponentInfo>();

/** Formats a field's TS hover type and optional JSDoc into concise tooltip text. */
export function formatFieldHover(
  component: string,
  fields: readonly string[],
  fieldTypes: Readonly<Record<string, CodeHover>> | undefined,
): string {
  return fields
    .map((field) => {
      const header = `${component}.${field}`;
      const info = fieldTypes?.[field];
      if (!info) return header;
      const cleanType = info.type.replace(/^\(property\)\s+/, "");
      return info.documentation
        ? `${header}\n${cleanType}\n${info.documentation}`
        : `${header}\n${cleanType}`;
    })
    .join("\n");
}

/** Lazily fetches a component's source definition and field TS types from the project LSP. */
export function useComponentCodeInfo(
  editor: EditorService,
  componentName: string,
): CodeComponentInfo | null {
  const [info, setInfo] = useState<CodeComponentInfo | null>(
    () => componentCache.get(componentName) ?? null,
  );
  useEffect(() => {
    const cached = componentCache.get(componentName);
    if (cached) {
      setInfo(cached);
      return;
    }
    let cancelled = false;
    void editor.service
      .post("/_editor/lsp/component", { component: componentName })
      .then((raw) => {
        if (cancelled) return;
        const parsed = raw as CodeComponentInfo;
        componentCache.set(componentName, parsed);
        setInfo(parsed);
      })
      .catch(() => {
        // Keep inspector responsive even if the LSP is restarting.
      });
    return () => {
      cancelled = true;
    };
  }, [editor, componentName]);
  return info;
}
