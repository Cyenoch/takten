import { logger } from "@takten/log";
import type { StartScreen, StartState } from "@takten/platform";

const log = logger("game");

/** The part of `wx` / `tt` that shows something without the game's canvas. */
export interface HostDialogs {
  showLoading(options: { readonly title: string }): void;
  hideLoading(): void;
  showModal(options: {
    readonly content: string;
    readonly showCancel: boolean;
    /** At most 4 characters on both hosts. */
    readonly confirmText?: string;
    readonly cancelText?: string;
    success(result: { readonly confirm?: boolean }): void;
    fail(error: { readonly errMsg: string }): void;
  }): void;
}

declare const wx: HostDialogs;
declare const tt: HostDialogs | undefined;

const MAX_LABEL = 4;

/** Without a label the host writes its own, e.g. "Confirm". */
const label = (key: "confirmText" | "cancelText", text: string) =>
  text.length <= MAX_LABEL ? { [key]: text } : {};

type Failed = StartState & { readonly status: "failed" };

/** The host's own loading sign and dialog. Their colours are the host's. */
export const startScreen: StartScreen = ({ texts }) => {
  const host = typeof tt === "undefined" ? wx : tt;
  let title = "";
  let failed: Failed | undefined;
  /** Nothing can close a dialog but the player, so it can be about something that is over. */
  let isOpen = false;

  const load = (next: string) => {
    if (next === title) return;
    if (next === "") host.hideLoading();
    else host.showLoading({ title: next });
    title = next;
  };
  const ask = (state: Failed) => {
    const { problem, retry, playAnyway } = state;
    const answer = (action: (() => void) | undefined) => {
      isOpen = false;
      action?.();
      // What came up meanwhile was not read yet.
      if (failed && failed !== state && !isOpen) ask(failed);
    };
    isOpen = true;
    host.showModal({
      content: problem.detail === undefined ? problem.text : `${problem.text}\n${problem.detail}`,
      showCancel: playAnyway !== undefined,
      ...(retry && label("confirmText", texts.retry)),
      ...(playAnyway && label("cancelText", texts.playAnyway)),
      success: ({ confirm }) => answer(confirm ? retry : (playAnyway ?? retry)),
      fail({ errMsg }) {
        // WeChat on Android below 6.7.2 calls cancel a failure.
        if (errMsg.endsWith("cancel")) return answer(playAnyway ?? retry);
        isOpen = false;
        log.error("The host shows no dialog: {errMsg}", { errMsg, problem: problem.text });
      },
    });
  };
  return (state) => {
    failed = state.status === "failed" ? state : undefined;
    if (state.status === "loading") {
      const { progress, problem } = state;
      const percent = Math.round(progress * 100);
      const known = percent === 0 ? "" : ` ${percent}%`;
      return load(problem ? `${problem.text} ${texts.retrying}` : `${texts.loading}${known}`);
    }
    load("");
    if (failed && !isOpen) ask(failed);
  };
};
