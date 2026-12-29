import {
  downloadErrorIn,
  type DownloadError,
  type StartProblem,
  type StartScreenOptions,
  type StartState,
} from "@takten/platform";

import type { StartFiles } from "./startFiles";

/** `startScreen` of `takten.json`, with every text and resolved display option. The first language is for players who read none of them. */
export type StartConfig = Omit<StartScreenOptions, "language" | "texts"> & {
  readonly languages: Readonly<Record<string, StartScreenOptions["texts"]>>;
};

/** What the start of a game needs of the screen that its host has shown since before the code arrived. */
export interface Start {
  readonly texts: StartScreenOptions["texts"];
  readonly show: (state: StartState) => void;
  /** Defaults to true. Log-only hosts cannot ask the player to retry or skip a file. */
  readonly interactive?: boolean;
  /** Starts the game from the beginning. Missing where the host cannot. */
  readonly restart?: () => void;
  /** Until this is called, every error that reaches nobody ends the start. */
  takeOver(): void;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function downloadProblem(error: DownloadError, texts: Start["texts"]): StartProblem {
  const { problem, passing, message } = error;
  if (problem === "server" && !passing) {
    return { reason: "brokenFile", text: texts.brokenFile, detail: message };
  }
  return { reason: problem, text: texts[problem] };
}

export function problemOf(error: unknown, texts: Start["texts"]): StartProblem {
  const download = downloadErrorIn(error);
  if (download) return downloadProblem(download, texts);
  return { reason: "error", text: texts.failed, detail: messageOf(error) };
}

export function showFiles(
  { show, texts }: Pick<Start, "show" | "texts">,
  files: StartFiles,
  progress = files.progress,
): void {
  const problem = files.problem && downloadProblem(files.problem, texts);
  if (files.waits && problem) show({ status: "failed", problem, retry: () => files.retry() });
  else show({ status: "loading", progress, ...(problem && { problem }) });
}
