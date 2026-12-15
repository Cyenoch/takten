import type { CrashReporterApi } from "../contracts";
import type { HostServicesApi, HostUncaught } from "./host";

const MAX_REPORTS = 20;
/** Realtime logs cut long lines. */
const MAX_LENGTH = 2000;

/** `at run (game.js:1:2)` in V8, `run@game.js:1:2` in JavaScriptCore. */
const FRAME = /^\s*at\s.+:\d+:\d+\)?$|^[\w$.<>/ ]*@\S+:\d+:\d+$/;

/** Only the lines that say where in the code: messages can hold a token or a player's name. */
const framesOf = (text: string): string[] =>
  text
    .split("\n")
    .filter((line) => FRAME.test(line))
    .map((line) => line.trim().replace(/[?#][^\s:)]*/g, ""));

function describe(error: unknown): string[] {
  if (!(error instanceof Error)) return [`a thrown ${typeof error}`];
  const { constructor, stack = "", message, cause } = error;
  const lines = [constructor.name, ...framesOf(message ? stack.replace(message, "") : stack)];
  return cause === undefined ? lines : [...lines, "caused by", ...describe(cause)];
}

export function createCrashReporter(
  api: HostServicesApi,
  log: { error(...args: string[]): void },
): CrashReporterApi & { dispose(): void } {
  const sent = new Set<string>();
  const send = (lines: readonly string[]) => {
    const text = lines.join("\n").slice(0, MAX_LENGTH);
    if (sent.size >= MAX_REPORTS || sent.has(text)) return;
    sent.add(text);
    log.error(text);
  };
  // WeChat puts the stack into the message, Douyin next to it.
  const onError = ({ message = "", stack = "" }: HostUncaught) =>
    send(["uncaught", ...framesOf(stack || message)]);
  const onRejection = ({ reason }: { readonly reason: unknown }) =>
    send(["unhandled rejection", ...describe(reason)]);
  api.onError?.(onError);
  api.onUnhandledRejection?.(onRejection);
  return {
    report: (error, where) => send(where ? [where, ...describe(error)] : describe(error)),
    dispose() {
      api.offError?.(onError);
      api.offUnhandledRejection?.(onRejection);
    },
  };
}
