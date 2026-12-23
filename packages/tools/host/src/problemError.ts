import type { Problem } from "./problems";

/** The message has all of it for people; `problems` is the same for programs. */
export class ProblemError extends Error {
  constructor(
    message: string,
    readonly problems: readonly Problem[],
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
