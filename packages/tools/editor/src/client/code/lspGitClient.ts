import type { GitDiffMode, GitRepoState, GitShowOutcome } from "../../git";
import type { EditorService } from "../editor";
import type { CodeNavigationHooks } from "./lspHelpers";
import { mergeDirtyBufferSearchResults, type CodeSearchResponse } from "./searchModel";
import { inferLanguageId, type CodeWorkspaceStore } from "./store";

export interface CodeGitClientHost {
  readonly editor: EditorService;
  readonly store: CodeWorkspaceStore;
  readonly isClosed: () => boolean;
  readonly readCurrentTabDraft: (file: string, fallbackText: string) => string;
  readonly getNavHooks: () => CodeNavigationHooks | null;
}

/**
 * Orchestrates code search, Git status refresh, and Git diff viewing with epoch/AbortController
 * cancellation so stale responses never overwrite newer workspace state.
 */
export class CodeGitClient {
  private gitStatusEpoch = 0;
  private gitStatusAbort: AbortController | null = null;
  private gitDiffEpoch = 0;
  private gitDiffAbort: AbortController | null = null;

  constructor(private readonly host: CodeGitClientHost) {}

  dispose(): void {
    this.gitStatusEpoch += 1;
    this.gitStatusAbort?.abort();
    this.gitStatusAbort = null;
    this.gitDiffEpoch += 1;
    this.gitDiffAbort?.abort();
    this.gitDiffAbort = null;
  }

  async searchCode(
    params: {
      readonly query: string;
      readonly caseSensitive: boolean;
      readonly wholeWord: boolean;
      readonly maxResults?: number;
      readonly maxFiles?: number;
    },
    signal?: AbortSignal,
  ): Promise<CodeSearchResponse> {
    const serverRes = (await this.host.editor.service.post(
      "/_editor/code/search",
      {
        query: params.query,
        caseSensitive: params.caseSensitive,
        wholeWord: params.wholeWord,
        ...(params.maxResults !== undefined ? { maxResults: params.maxResults } : {}),
        ...(params.maxFiles !== undefined ? { maxFiles: params.maxFiles } : {}),
      },
      signal,
    )) as CodeSearchResponse;
    const dirtyTabs = this.host.store.state.tabs
      .filter((t) => t.dirty && !t.binary && !t.file.startsWith("engine/"))
      .map((t) => ({ file: t.file, text: this.host.readCurrentTabDraft(t.file, t.text) }));
    return mergeDirtyBufferSearchResults(serverRes, dirtyTabs, {
      query: params.query,
      caseSensitive: params.caseSensitive,
      wholeWord: params.wholeWord,
      maxResults: params.maxResults ?? 500,
      maxFiles: params.maxFiles ?? 100,
    });
  }

  async refreshGitStatus(): Promise<void> {
    this.gitStatusAbort?.abort();
    const epoch = ++this.gitStatusEpoch;
    const ac = new AbortController();
    this.gitStatusAbort = ac;

    const current = this.host.store.state.gitStatus;
    const previous =
      current.kind === "ready"
        ? current.repo
        : current.kind === "loading" || current.kind === "error"
          ? current.previous
          : undefined;
    this.host.store.set({
      gitStatus: {
        kind: "loading",
        ...(previous !== undefined ? { previous } : {}),
      },
    });

    try {
      const repo = (await this.host.editor.service.post(
        "/_editor/git/status",
        {},
        ac.signal,
      )) as GitRepoState;
      if (epoch !== this.gitStatusEpoch || ac.signal.aborted || this.host.isClosed()) return;
      this.gitStatusAbort = null;
      if (repo.kind === "error") {
        this.host.store.set({
          gitStatus: {
            kind: "error",
            message: repo.message,
            ...(previous !== undefined ? { previous } : {}),
          },
        });
        return;
      }
      this.host.store.set({ gitStatus: { kind: "ready", repo } });
    } catch (error) {
      if (epoch !== this.gitStatusEpoch || ac.signal.aborted || this.host.isClosed()) return;
      this.gitStatusAbort = null;
      this.host.store.set({
        gitStatus: {
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
          ...(previous !== undefined ? { previous } : {}),
        },
      });
    }
  }

  async openGitDiff(
    file: string,
    mode: GitDiffMode = "working-vs-staged",
    options?: {
      readonly recordHistory?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<void> {
    if (options?.signal?.aborted) return;
    const navHooks = this.host.getNavHooks();
    if (options?.recordHistory !== false) {
      navHooks?.captureBeforeNavigation();
    }
    this.gitDiffAbort?.abort();
    const epoch = ++this.gitDiffEpoch;
    const ac = new AbortController();
    this.gitDiffAbort = ac;
    const onOuterAbort = () => ac.abort();
    options?.signal?.addEventListener("abort", onOuterAbort, { once: true });

    try {
      const res = (await this.host.editor.service.post(
        "/_editor/git/show",
        { file, mode },
        ac.signal,
      )) as GitShowOutcome;
      if (
        epoch !== this.gitDiffEpoch ||
        ac.signal.aborted ||
        options?.signal?.aborted ||
        this.host.isClosed()
      ) {
        return;
      }
      this.gitDiffAbort = null;
      if (!res.ok) {
        throw new Error(res.message);
      }
      this.host.store.set({
        mode: "code",
        activeDiff: {
          file: res.file,
          mode: res.mode,
          languageId: inferLanguageId(res.file),
          originalLabel: res.originalLabel,
          modifiedLabel: res.modifiedLabel,
          originalText: res.originalText,
          modifiedText: res.modifiedText,
          originalBinary: res.originalBinary,
          modifiedBinary: res.modifiedBinary,
          truncated: res.truncated,
        },
      });
      if (options?.recordHistory !== false) {
        this.host.getNavHooks()?.onCodeDiffOpened(res.file, res.mode);
      }
    } catch (error) {
      if (
        epoch !== this.gitDiffEpoch ||
        ac.signal.aborted ||
        options?.signal?.aborted ||
        this.host.isClosed()
      ) {
        return;
      }
      this.gitDiffAbort = null;
      throw error;
    } finally {
      options?.signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  closeGitDiff(): void {
    this.gitDiffEpoch += 1;
    this.gitDiffAbort?.abort();
    this.gitDiffAbort = null;
    this.host.store.setActiveDiff(null);
  }
}
