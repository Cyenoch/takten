import { isLocalId } from "@takten/scene";
import { Schema } from "effect";

/** Extracts the first readable validation message from TanStack Form / Standard Schema errors. */
export function issueText(errors: readonly unknown[]): string | null {
  for (const error of errors) {
    if (typeof error === "string" && error !== "") return error;
    if (error !== null && typeof error === "object" && "message" in error) {
      const { message } = error as { readonly message?: unknown };
      if (typeof message === "string" && message !== "") return message;
    }
  }
  return null;
}

/** Mirrors the relative project path rule in `packages/commands/src/assetRename.ts`. */
export const isProjectPath = (text: string): boolean =>
  !/[\\\0]|^[A-Za-z]:/.test(text) &&
  text.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/** Builds the project-relative destination path sent to `asset.rename`. */
export const assetRenamePath = (parent: string, name: string): string =>
  parent === "" ? name : `${parent}/${name}`;

export interface ComposingKeyEvent {
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly nativeEvent?: {
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  };
}

/** Whether a keyboard event belongs to an active IME composition (standard flag or keyCode 229). */
export function isComposing(event: ComposingKeyEvent): boolean {
  const native = event.nativeEvent ?? event;
  return native.isComposing === true || native.keyCode === 229;
}

/** Returns `+1` / `-1` when an arrow key should step `NumberField`, or `null` during IME composition or read-only mode. */
export function numberArrowSign(
  event: ComposingKeyEvent & { readonly key: string },
  readOnly: boolean,
): 1 | -1 | null {
  if (readOnly || isComposing(event)) return null;
  return event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : null;
}

export interface InlineRenameKeyEvent extends ComposingKeyEvent {
  readonly key: string;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface InlineRenameController {
  onBlur(hasError: boolean): void;
  onEnter(): void;
  onEscape(): void;
  onKeyDown(event: InlineRenameKeyEvent): void;
  onSubmitValue(value: string): void;
}

/**
 * Guards an inline rename input so finishing happens at most once. When `onDone` moves focus back
 * to the parent list while the input is still mounted, the resulting synchronous blur is ignored.
 */
export function createInlineRename({
  initial,
  onDone,
  submit,
}: {
  readonly initial: string;
  onDone(to: string): void;
  submit(): void | Promise<void>;
}): InlineRenameController {
  let finished = false;
  let submitting = false;

  const finish = (to: string) => {
    if (finished) return;
    finished = true;
    onDone(to);
  };

  return {
    onBlur(hasError: boolean) {
      if (finished || submitting) return;
      if (hasError) {
        finish(initial);
        return;
      }
      submitting = true;
      void Promise.resolve(submit()).finally(() => {
        submitting = false;
        if (!finished) finish(initial);
      });
    },
    onEnter() {
      if (finished || submitting) return;
      submitting = true;
      void Promise.resolve(submit()).finally(() => {
        submitting = false;
      });
    },
    onEscape() {
      finish(initial);
    },
    onKeyDown(event: InlineRenameKeyEvent) {
      event.stopPropagation();
      if (isComposing(event)) return;
      if (event.key === "Enter") {
        event.preventDefault();
        if (finished || submitting) return;
        submitting = true;
        void Promise.resolve(submit()).finally(() => {
          submitting = false;
        });
      } else if (event.key === "Escape") {
        event.preventDefault();
        finish(initial);
      }
    },
    onSubmitValue(value: string) {
      finish(value.trim());
    },
  };
}

export const createLayoutNameSchema = (messages: { readonly empty: string }) =>
  Schema.toStandardSchemaV1(
    Schema.Struct({
      name: Schema.String.check(
        Schema.makeFilter((value) => value.trim().length > 0 || messages.empty),
      ),
    }),
  );

export const createEntityRenameSchema = (messages: {
  readonly empty: string;
  readonly invalid: string;
}) =>
  Schema.toStandardSchemaV1(
    Schema.Struct({
      name: Schema.String.check(
        Schema.makeFilter((value) => {
          const trimmed = value.trim();
          if (trimmed === "") return messages.empty;
          if (!isLocalId(trimmed)) return messages.invalid;
          return true;
        }),
      ),
    }),
  );

export const createAssetRenameSchema = (
  messages: {
    readonly empty: string;
    readonly invalid: string;
  },
  parent = "",
) =>
  Schema.toStandardSchemaV1(
    Schema.Struct({
      name: Schema.String.check(
        Schema.makeFilter((value) => {
          const trimmed = value.trim();
          if (trimmed === "") return messages.empty;
          if (!isProjectPath(assetRenamePath(parent, trimmed))) return messages.invalid;
          return true;
        }),
      ),
    }),
  );
