import { DataError, DataReader } from "@takten/assets";
import { DocumentError, jsonPointer, sortedKeys } from "@takten/scene";

import {
  isDataObject,
  isList,
  shareData,
  type DataKind,
  type DataRoot,
  type DataValue,
} from "./data";

export interface ReaderKindOptions extends Pick<
  DataKind,
  "suffix" | "renameName" | "assets" | "commands" | "checkEdit" | "assetIssues"
> {
  /** The function the game reads the file with. Only its checks are used, not what it returns. */
  readonly read: (r: DataReader) => unknown;
}

/** `value` with the keys of every object sorted; the same object where they are. */
function sorted<T extends DataValue>(value: T): T {
  if (isList(value)) {
    const items = value.map(sorted);
    return (items.every((item, i) => item === value[i]) ? value : items) as T;
  }
  if (!isDataObject(value)) return value;
  const keys = Object.keys(value);
  const entries = sortedKeys(value).map((key) => [key, sorted(value[key] as DataValue)] as const);
  const same = entries.every(([key, item], i) => key === keys[i] && item === value[key]);
  return (same ? value : Object.fromEntries(entries)) as T;
}

/** Sorted keys, two spaces, lists of numbers on one line, a trailing newline. */
function write(value: DataValue, indent = ""): string {
  const inner = `${indent}  `;
  const block = (open: string, lines: readonly string[], close: string) =>
    lines.length === 0
      ? open + close
      : `${open}\n${lines.map((line) => inner + line).join(",\n")}\n${indent}${close}`;
  if (isList(value)) {
    if (value.length > 0 && value.every((item) => typeof item === "number")) {
      return `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
    }
    return block(
      "[",
      value.map((item) => write(item, inner)),
      "]",
    );
  }
  if (!isDataObject(value)) return JSON.stringify(value);
  const lines = sortedKeys(value).map(
    (key) => `${JSON.stringify(key)}: ${write(value[key] as DataValue, inner)}`,
  );
  return block("{", lines, "}");
}

/** The `DataKind` of a format that the game reads with a function that takes a `DataReader`. */
export function readerKind<C extends NonNullable<DataKind["commands"]>>(
  options: ReaderKindOptions & { readonly commands: C },
): DataKind & { readonly commands: C };
export function readerKind(options: ReaderKindOptions): DataKind;
export function readerKind({
  suffix,
  read,
  renameName,
  assets,
  assetIssues,
  commands,
  checkEdit,
}: ReaderKindOptions): DataKind {
  return {
    suffix,
    normalize(raw, file, previous) {
      const reader = new DataReader(raw, `"${file}"`);
      try {
        read(reader);
      } catch (error) {
        // Anything else is a mistake in `read`, not in the file.
        if (!(error instanceof DataError)) throw error;
        const path = jsonPointer(error.path.map(String));
        throw new DocumentError({ issues: [{ file, path, message: error.reason }] });
      }
      return shareData(previous, sorted(raw as DataRoot));
    },
    serialize: (data) => `${write(data)}\n`,
    ...(renameName && { renameName }),
    ...(assets && { assets }),
    ...(assetIssues && { assetIssues }),
    ...(commands && { commands }),
    ...(checkEdit && { checkEdit }),
  };
}
