import { Schema } from "effect";

/**
 * "network": no answer from the server, so it may work when the player is online again. "server": it has the file not or
 * not right, which only the makers can repair. "storage": the device has no room for it.
 */
export type DownloadProblem = "network" | "server" | "storage";

export interface DownloadErrorOptions {
  /** Whether it may work a little later without anybody doing something. Default: only for "network". */
  readonly passing?: boolean;
  readonly cause?: unknown;
}

/** Why a file did not come over the network or could not be stored on the device. */
export class DownloadError extends Schema.TaggedError<DownloadError>()("DownloadError", {
  problem: Schema.Literals(["network", "server", "storage"]),
  detail: Schema.String,
  passing: Schema.Boolean,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export const downloadError = (
  problem: DownloadProblem,
  detail: string,
  { passing = problem === "network", cause }: DownloadErrorOptions = {},
): DownloadError =>
  new DownloadError({
    problem,
    detail,
    passing,
    ...(cause !== undefined && { cause }),
  });

/** For an answer that is not the file. `what` names the request. */
export const statusError = (what: string, status: number): DownloadError =>
  new DownloadError({
    problem: "server",
    detail: `${what}: ${status}`,
    passing: status === 408 || status === 429 || status >= 500,
  });

/** The `DownloadError` behind an error of a loader, which may have wrapped it. */
export function downloadErrorIn(error: unknown): DownloadError | undefined {
  let current = error;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    if (current instanceof DownloadError) return current;
    seen.add(current);
    current = (current as { readonly cause?: unknown }).cause;
  }
  return undefined;
}
