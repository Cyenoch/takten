import { BuildServiceKey } from "@takten/build";
import { CommandError, FILE_COMMANDS } from "@takten/commands";
import { formatIssue } from "@takten/scene";
import {
  commandCall,
  openSession,
  scriptInput,
  type AgentSession,
  type EditPreview,
  type EditReceipt,
  type OpenSessionOptions,
  type ScriptPlan,
  type SessionCatalog,
} from "@takten/session";
import { RequestError } from "@takten/session/client";
import { formatProblem, ProblemError, type Problem, type ToolHost } from "@takten/tools-host";
import { Effect, JsonSchema, Schema } from "effect";
import { snapshotFields, type SnapshotSelection } from "./snapshot";

const alone = [...FILE_COMMANDS].join(", ");

/**
 * What `takten apply` and the tool `edit` take. Which commands there are and what they take is left to the session
 * that runs the edit: the one of an open editor can have other commands than the code on disk.
 */
export const editSchema = Schema.Struct({
  ...snapshotFields,
  label: Schema.String.check(Schema.isMinLength(1))
    .annotate({ default: "Edit", description: "Names the undo step in the editor" })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed("Edit"))),
  commands: Schema.Array(commandCall)
    .check(Schema.isMinLength(1))
    .annotate({
      description: `Run in order; if one fails, none of them has any effect. Each of these has to be the only one: ${alone}`,
    }),
  dryRun: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Preview expected entity/component diffs and validate without mutating files or session",
    }),
  ),
  idempotencyKey: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((text) => text.trim().length > 0 || "idempotencyKey must not be empty"),
    ).annotate({
      description:
        "Optional bounded idempotency key to deduplicate identical retries and reject conflicts",
    }),
  ),
});

/**
 * The JSON Schema of an edit that tells agents the commands, which a session has told this process: see
 * `SessionCatalog`. It is for reading; the session that runs an edit checks it.
 */
export function editInputOf({
  commands,
  definitions,
}: Pick<SessionCatalog, "commands" | "definitions">): object {
  const { schema } = Schema.toJsonSchemaDocument(editSchema, { onExcessProperty: "error" });
  const properties = schema.properties as Readonly<
    Record<string, Readonly<Record<string, unknown>>>
  >;
  const calls = commands.map(({ name, description, input }) => ({
    type: "object",
    description,
    properties: {
      name: { type: "string", const: name },
      input,
    },
    required: ["name", "input"],
    additionalProperties: false,
  }));
  return {
    $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12,
    ...schema,
    properties: {
      ...properties,
      commands: { ...properties.commands, items: { oneOf: calls } },
    },
    ...(Object.keys(definitions).length > 0 ? { $defs: definitions } : {}),
  };
}

export interface Edit extends SnapshotSelection {
  readonly label: string;
  readonly commands: readonly (typeof commandCall.Type)[];
  readonly dryRun?: boolean;
  readonly idempotencyKey?: string;
}

export type EditResult = EditReceipt;
export type DryRunEditResult = EditPreview;

const mapRequestError = (error: unknown): unknown => {
  if (error instanceof RequestError || error instanceof CommandError) {
    const issues = error.issues.map((issue) => `\n  ${formatIssue(issue)}`).join("");
    const message = `${error.code}: ${error.message}${issues}`;
    if (error instanceof RequestError && error.code === "CONFLICT") {
      const { currentRevision } = error;
      return new ProblemError(
        `[edit] ${message}`,
        [
          {
            severity: "error",
            code: error.code,
            message,
            ...(currentRevision !== undefined && { currentRevision }),
          },
        ],
        { cause: error },
      );
    }
    return new Error(`[edit] ${message}`, { cause: error });
  }
  return error;
};

/** Connects to the project for one piece of work, and reports refusals as errors of the project. */
export function withSession<T>(
  host: ToolHost,
  work: (session: AgentSession) => Promise<T>,
  selection: SnapshotSelection & Pick<OpenSessionOptions, "trustScripts" | "pinUntilClose"> = {},
): Effect.Effect<T, unknown> {
  return Effect.scoped(
    Effect.gen(function* () {
      const session = yield* Effect.acquireRelease(
        openSession(host, selection).pipe(Effect.mapError(mapRequestError)),
        (active) => Effect.sync(() => active.close()),
      );
      return yield* Effect.tryPromise({
        try: () => work(session),
        catch: mapRequestError,
      });
    }),
  );
}

export const scriptPreviewInput = Schema.Struct({ ...scriptInput.fields, ...snapshotFields });

export function previewScript(
  host: ToolHost,
  { source, expectedRevision, ...input }: typeof scriptPreviewInput.Type,
) {
  return withSession(
    host,
    ({ client }) =>
      client.request({
        type: "scriptPreview",
        input,
        ...(expectedRevision !== undefined && { expectedRevision }),
      }),
    { trustScripts: true, ...(source && { source }) },
  );
}

export function applyScript(host: ToolHost, plan: ScriptPlan, selection: SnapshotSelection) {
  if (
    (selection.source !== undefined && selection.source !== plan.source) ||
    (selection.expectedRevision !== undefined && selection.expectedRevision !== plan.revision)
  ) {
    return Effect.fail(
      mapRequestError(
        new RequestError({
          code: "CONFLICT",
          message: `${plan.input.script}: reviewed plan requires ${plan.source} revision ${plan.revision}`,
          issues: [],
        }),
      ),
    );
  }
  return withSession(host, ({ client }) => client.request({ type: "scriptApply", plan }), {
    trustScripts: true,
    source: plan.source,
  });
}

/** The owner validates the same payload and revision for preview and commit. */
export function dryRunEdit(host: ToolHost, edit: Edit): Effect.Effect<EditPreview, unknown> {
  const { label, commands, expectedRevision, idempotencyKey } = edit;
  return withSession(
    host,
    ({ client }) =>
      client.request({
        type: "preview",
        label,
        commands,
        ...(expectedRevision !== undefined && { expectedRevision }),
        ...(idempotencyKey !== undefined && { idempotencyKey }),
      }),
    edit,
  );
}

export function applyEdit(host: ToolHost, edit: Edit): Effect.Effect<EditReceipt, unknown> {
  const { label, commands, idempotencyKey } = edit;
  const batch = { label, commands, ...(idempotencyKey !== undefined && { idempotencyKey }) };
  return withSession(
    host,
    async ({ client }) => {
      const expectedRevision =
        edit.expectedRevision ?? (await client.request({ type: "preview", ...batch })).revision;
      return client.request({ type: "edit", ...batch, expectedRevision });
    },
    edit,
  );
}

/** Runs the imports, and returns what a refused one says: somebody may have opened the project to repair that. */
export function importProject(host: ToolHost): Effect.Effect<readonly Problem[], unknown> {
  return Effect.gen(function* () {
    const build = yield* host.service(BuildServiceKey);
    const refused: Problem[] = [];
    yield* build.generateModules((problems) => refused.push(...problems));
    return refused;
  });
}

/** What an edit has done for an import that was refused before it. */
export function importAgain(host: ToolHost): Effect.Effect<string, unknown> {
  return Effect.gen(function* () {
    const refused = yield* importProject(host);
    if (refused.length === 0) return "the import that was refused before is done now";
    return `still refused:\n${refused.map(formatProblem).join("\n")}`;
  });
}

export function describeEdit({ changed, unsaved, moved, replay }: EditResult): string {
  if (replay) return "replayed idempotently (no duplicate changes)";
  const saved = changed.filter((file) => !unsaved.includes(file));
  const lines = moved.map(({ from, to }) => `moved ${from} to ${to}`);
  if (saved.length > 0) lines.push(`saved: ${saved.join(", ")}`);
  if (unsaved.length > 0) {
    lines.push(`changed in the open editor, not saved yet: ${unsaved.join(", ")}`);
  }
  return lines.join("\n") || "nothing changed";
}
