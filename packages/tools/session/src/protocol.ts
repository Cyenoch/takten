import type {
  ChangeEvent,
  CommandCall,
  CommandErrorCode,
  DataRoot,
  DataValue,
  DocumentOp,
  DryRunReport,
  EditImpact,
  FieldExplanation,
  ExpectedValue,
  FileMove,
  Source,
} from "@takten/commands";
import type { DocumentIssue, SourceDocument, SceneTarget } from "@takten/scene";
import { Schema } from "effect";

import type { SessionCatalog } from "./catalog";
import type { DocumentsState } from "./documents";
import { authoringScriptName } from "./scriptName";

/** A command by its name, with what it takes. The session that runs it knows the commands and checks the input. */
export const commandCall = Schema.Struct({ name: Schema.String, input: Schema.Json });

export const maxScriptCommands = 1024;
export const scriptCommands = Schema.Array(commandCall).check(
  Schema.isMaxLength(maxScriptCommands),
);
const target = Schema.Struct({ file: Schema.NonEmptyString, entity: Schema.NonEmptyString });
export const scriptInput = Schema.Struct({
  script: Schema.String.check(Schema.isPattern(authoringScriptName)),
  seed: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff })),
  args: Schema.optionalKey(Schema.JsonObject),
  replace: Schema.optionalKey(Schema.Array(target).check(Schema.isMaxLength(maxScriptCommands))),
});
export const scriptPlan = Schema.Struct({
  input: scriptInput,
  revision: Schema.NonEmptyString,
  source: Schema.Literals(["disk", "session"]),
  sourceHash: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  commands: scriptCommands,
  affectedFiles: Schema.Array(Schema.String),
  paths: Schema.Array(Schema.Struct({ file: Schema.String, path: Schema.Array(Schema.String) })),
  skipped: Schema.Array(target),
  conflicts: Schema.Array(
    Schema.Struct({
      ...target.fields,
      current: Schema.Json,
      proposed: Schema.Json,
      replace: Schema.Boolean,
    }),
  ),
});
export type ScriptPlan = typeof scriptPlan.Type;

const dataValue: Schema.Codec<DataValue> = Schema.Json;
const revision = Schema.NonEmptyString;
const expectedRevision = Schema.optionalKey(revision);
const page = {
  expectedRevision,
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  cursor: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(1024))),
};
export const explainInput = Schema.Struct({
  domain: Schema.optionalKey(Schema.Literals(["game", "presentation"])),
  ...page,
  ...target.fields,
  component: Schema.NonEmptyString,
  field: Schema.NonEmptyString,
});
export const impactInput = Schema.Struct({
  ...page,
  commands: Schema.Array(commandCall).check(Schema.isMinLength(1)),
  maxEntities: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100000 })),
  ),
});
const batch = {
  label: Schema.NonEmptyString,
  commands: Schema.Array(commandCall).check(Schema.isMinLength(1)),
  idempotencyKey: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((key) => key.trim().length > 0 || "empty idempotencyKey"),
    ),
  ),
};

export const saveScope = Schema.Struct({
  files: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  expectedRevision: revision,
  contributors: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
});

const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export const bakeApproval = Schema.Struct({
  candidateHash: digest,
  expectedRevision: digest,
  idempotencyKey: Schema.NonEmptyString.check(
    Schema.isMaxLength(128),
    Schema.makeFilter((key) => key.trim().length > 0 || "empty idempotencyKey"),
  ),
});
export const bakePublication = Schema.Struct({
  ...bakeApproval.fields,
  requestHash: digest,
  source: Schema.Literals(["session", "disk"]),
});
export type BakePublication = typeof bakePublication.Type;
export interface BakeReceipt extends BakePublication {
  readonly manifest: string;
  readonly generation: string;
  readonly revision: string;
}

const request = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("publishSprites"),
    stage: Schema.String.check(Schema.isUUID()),
    name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)),
    expectedRevision: digest,
    previous: Schema.NullOr(digest),
    digest,
  }),
  Schema.Struct({ type: Schema.Literal("publishBake"), input: bakePublication }),
  Schema.Struct({ type: Schema.Literal("explain"), ...explainInput.fields }),
  Schema.Struct({ type: Schema.Literal("impact"), ...impactInput.fields }),
  Schema.Struct({ type: Schema.Literal("scriptPreview"), input: scriptInput, expectedRevision }),
  Schema.Struct({ type: Schema.Literal("scriptApply"), plan: scriptPlan }),
  Schema.Struct({ type: Schema.Literal("snapshot"), expectedRevision }),
  Schema.Struct({ type: Schema.Literal("list"), expectedRevision }),
  Schema.Struct({ type: Schema.Literal("preview"), ...batch, expectedRevision }),
  Schema.Struct({ type: Schema.Literal("edit"), ...batch, expectedRevision: revision }),
  Schema.Struct({ type: Schema.Literal("save"), ...saveScope.fields }),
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
  Schema.Struct({ type: Schema.Literal("read"), file: Schema.String, expectedRevision }),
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
  readonly currentRevision?: string;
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
  /** Project-relative file to active source draft revision. The draft text stays with its owner. */
  readonly sourceDrafts?: Readonly<Record<string, string>>;
  /** Registered asset paths referenced by each active draft. */
  readonly sourceDraftAssets?: Readonly<Record<string, readonly string[]>>;
  /** Who is in the middle of a transaction; other edits are refused until it ends. */
  readonly busy: { readonly source: Source; readonly label: string } | null;
}

export interface ProjectIdentity {
  readonly source: "session" | "disk";
  readonly revision: string;
}

export interface ProjectSnapshot extends ProjectIdentity {
  readonly diskRevision: string;
  readonly compilerRevision?: string;
  readonly files: Record<string, string>;
  readonly deleted: readonly string[];
}

export interface ProjectListing extends ProjectIdentity, DocumentsState {
  readonly files: readonly string[];
  readonly contributors: Readonly<Record<string, readonly string[]>>;
}

export interface EditPreview extends DryRunReport, ProjectIdentity {
  readonly dryRun: true;
  readonly operation: string;
}

export interface EditReceipt extends ProjectIdentity {
  readonly baseRevision: string;
  readonly operation: string;
  readonly changed: readonly string[];
  readonly unsaved: readonly string[];
  readonly moved: readonly FileMove[];
  readonly replay?: boolean;
}

export interface SaveReceipt extends ProjectIdentity {
  readonly saved: readonly string[];
  readonly unsaved: readonly string[];
}

export type ReadResult = ProjectIdentity &
  Pick<DocumentsState, "conflicts"> &
  (
    | { readonly format: "csv"; readonly text: string }
    | { readonly format: "json"; readonly content: DataRoot }
  );

export interface ImpactPage
  extends ProjectIdentity, Pick<EditImpact, "items" | "totals" | "complete"> {
  readonly affectedFiles: readonly string[];
  readonly nextCursor?: string;
}

export interface ExplanationPage extends ProjectIdentity, FieldExplanation {
  readonly complete: boolean;
  readonly nextCursor?: string;
}

export interface SessionResults {
  publishSprites: { path: string; digest: string; frames: number };
  publishBake: BakeReceipt;
  explain: ExplanationPage;
  impact: ImpactPage;
  scriptPreview: ScriptPlan;
  scriptApply: EditReceipt;
  read: ReadResult;
  snapshot: ProjectSnapshot;
  list: ProjectListing;
  preview: EditPreview;
  edit: EditReceipt;
  save: SaveReceipt;
}

export type SessionResult = SessionResults[keyof SessionResults];
export type ReplyFor<R extends SessionRequest> = R extends { type: "save" }
  ? R extends { files: readonly string[] }
    ? SaveReceipt
    : void
  : R["type"] extends keyof SessionResults
    ? SessionResults[R["type"]]
    : void;

export type ServerMessage =
  | {
      readonly type: "hello";
      /** Private to this connection. History exposes only the stable source. */
      readonly connectionId: string;
      /** Who this client is. Sent again when it reconnects, it gets its undo steps back. */
      readonly source: Source;
      /** Current `startScene` of the project served by this session. */
      readonly startScene: SceneTarget;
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
      readonly sources?: SessionCatalog["sources"];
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
      readonly result?: SessionResult;
    };
