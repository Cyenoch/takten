import type {
  ChangeEvent,
  CommandCall,
  CommandErrorCode,
  DataRoot,
  DataValue,
  DocumentOp,
  ExpectedValue,
  FileMove,
  Source,
} from "@takten/commands";
import type { DocumentIssue, SourceDocument } from "@takten/scene";
import { Schema } from "effect";

import type { SessionCatalog } from "./catalog";
import type { DocumentsState } from "./documents";

/** A command by its name, with what it takes. The session that runs it knows the commands and checks the input. */
export const commandCall = Schema.Struct({ name: Schema.String, input: Schema.Json });

const dataValue: Schema.Codec<DataValue> = Schema.Json;

const request = Schema.Union([
  /** One command as its own undo step. */
  Schema.Struct({ type: Schema.Literal("run"), ...commandCall.fields }),
  /** Opens this client's transaction, e.g. when a drag starts. */
  Schema.Struct({
    type: Schema.Literal("begin"),
    label: Schema.String.check(Schema.isMinLength(1)),
  }),
  /** Replaces everything the open transaction did so far, so a drag only ever sends its latest state. */
  Schema.Struct({ type: Schema.Literal("update"), commands: Schema.Array(commandCall) }),
  Schema.Struct({ type: Schema.Literal("commit") }),
  Schema.Struct({ type: Schema.Literal("bail") }),
  Schema.Struct({ type: Schema.Literal("undo") }),
  Schema.Struct({ type: Schema.Literal("redo") }),
  /** Takes back one step, also one that is not the last. */
  Schema.Struct({ type: Schema.Literal("undoStep"), step: Schema.Int }),
  /** Gives up on an undo step that conflicts with a later change by someone else. */
  Schema.Struct({ type: Schema.Literal("discardUndo") }),
  /** Writes every changed document that is not in conflict; the error `NOT_SAVED` names those that are. */
  Schema.Struct({ type: Schema.Literal("save") }),
  /** Reads one editable document or data file using this session's current `DataKind` generation. */
  Schema.Struct({ type: Schema.Literal("read"), file: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("resolveConflict"),
    file: Schema.String,
    /** `disk` drops the unsaved edits; `editor` lets the next save overwrite the file. */
    keep: Schema.Literals(["disk", "editor"]),
    /**
     * What the client saw, as `status` has it: the places to decide, or the `version` for the whole file. Refused with
     * `OUTDATED` if that has changed since.
     */
    seen: Schema.Union([
      Schema.String,
      Schema.Array(
        Schema.Struct({
          path: Schema.Array(Schema.String),
          editor: Schema.optionalKey(dataValue),
          disk: Schema.optionalKey(dataValue),
        }),
      ).check(Schema.isMinLength(1)),
    ]),
  }),
]);

/** Every message from a client. The server answers each one with a `reply` that has the same `id`. */
export const clientMessage = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  request,
});

export type SessionRequest = (typeof request)["Type"];
export type ClientMessage = (typeof clientMessage)["Type"];

export interface HistoryItem {
  readonly id: number;
  readonly source: Source;
  readonly label: string;
  /** When it happened, in milliseconds since 1970. */
  readonly time: number;
  readonly commands: readonly CommandCall[];
  readonly applied: boolean;
  readonly moves: readonly FileMove[];
  /** The first changes of single values, for people to read. Use `changed` messages to follow the documents. */
  readonly values: readonly DocumentOp[];
  /** How many values changed in total, counting whole entities and components as one. */
  readonly changes: number;
}

export interface SessionError {
  readonly code:
    | CommandErrorCode
    | "MANAGED_IN_SOURCE_EDIT"
    | "BAD_MESSAGE"
    | "OUTSIDE_PROJECT"
    | "NOT_SAVED"
    | "OUTDATED"
    | "CONNECTION_LOST"
    | "INTERNAL";
  readonly message: string;
  readonly issues: readonly DocumentIssue[];
  /** Structured current value returned on conditional write conflicts (`expected` mismatch). */
  readonly actual?: ExpectedValue;
}

/** Authoritative server-hosted undo/redo metadata for a single client source. */
export interface UndoStatus {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Label of the next undoable step for this client, or null when `canUndo` is false. */
  readonly undoLabel: string | null;
  /** Label of the next redoable step for this client, or null when `canRedo` is false. */
  readonly redoLabel: string | null;
  /** Exact HistoryEntry IDs currently retained on this client's redo stack. */
  readonly redoIds?: readonly number[];
  /** Number of undoable steps currently retained on this client's stack. */
  readonly depth: number;
  /** Monotonic revision incremented on every committed history change, undo, redo, or discard. */
  readonly revision: number;
}

/** What a client has to know besides the documents; sent in full with each change. */
export interface SessionStatus extends DocumentsState, UndoStatus {
  /** Who is in the middle of a transaction; other edits are refused until it ends. */
  readonly busy: { readonly source: Source; readonly label: string } | null;
}

export type ReadResult =
  | { readonly format: "csv"; readonly text: string }
  | { readonly format: "json"; readonly content: DataRoot };

export type ServerMessage =
  | {
      readonly type: "hello";
      /** Who this client is. Sent again when it reconnects, it gets its undo steps back. */
      readonly source: Source;
      /** Current `startScene` of the project served by this session. */
      readonly startScene: string;
      /** Project-relative path of the assets folder (POSIX separators, e.g. `"assets"`). */
      readonly assetsFolder: string;
      /** Every file of the assets folder, by the name documents use. */
      readonly assets: readonly string[];
      readonly catalog: SessionCatalog;
      readonly documents: Readonly<Record<string, SourceDocument>>;
      /** Data files, e.g. tile sets. */
      readonly data: Readonly<Record<string, DataRoot>>;
      readonly history: readonly HistoryItem[];
      readonly status: SessionStatus;
    }
  | {
      readonly type: "changed";
      readonly kind: ChangeEvent["kind"];
      readonly source: Source;
      /** Files that got another name; for `applyMoves`, before `ops`. */
      readonly moves: readonly FileMove[];
      /** What changed, in order, for `applyDocumentOps` and, in data files, `applyDataOps`. */
      readonly ops: readonly Omit<DocumentOp, "before">[];
      /** The step that was added, undone or redone. */
      readonly entry: HistoryItem | null;
      readonly status: SessionStatus;
    }
  | { readonly type: "status"; readonly status: SessionStatus }
  | { readonly type: "assets"; readonly assets: readonly string[] }
  | {
      readonly type: "reply";
      readonly id: number;
      readonly error: SessionError | null;
      readonly result?: ReadResult;
    };
