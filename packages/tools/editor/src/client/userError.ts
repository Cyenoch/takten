/** Something the user did cannot work. `title` is shown as it is. */
export class UserError extends Error {
  constructor(
    readonly title: string,
    detail = "",
  ) {
    super(detail);
    this.name = "UserError";
  }
}

/** Client-side Play runtime exception; prevents Play faults from being labeled "Internal server error". */
export class PlayRuntimeError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "PlayRuntimeError";
    if (cause instanceof Error && cause.stack) {
      this.stack = cause.stack;
    }
  }
}
