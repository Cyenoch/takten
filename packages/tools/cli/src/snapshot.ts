import {
  captureBuildInputs,
  savedBuildInputs,
  type ProjectSnapshot,
  type SnapshotReceipt,
} from "@takten/build";
import { licenses } from "@takten/release";
import { findSession, openSession } from "@takten/session";
import { CliUsageError, type ProjectOverrides, type ToolHost } from "@takten/tools-host";
import { Effect, Option, Schema, type Scope } from "effect";
import { Flag } from "effect/cli";

export const sourceHelp =
  "Uses accepted Editor changes when attached, otherwise saved files. Select disk for saved input or session to require an open Editor.";

export const snapshotFields = {
  source: Schema.optionalKey(
    Schema.Literals(["session", "disk"]).annotate({ description: sourceHelp }),
  ),
  expectedRevision: Schema.optionalKey(
    Schema.NonEmptyString.annotate({ description: "Require this exact project revision" }),
  ),
};

export interface SnapshotSelection {
  readonly source?: "session" | "disk";
  readonly expectedRevision?: string;
}

export const snapshotFlags = {
  source: Flag.Literals("source", ["session", "disk"]).pipe(
    Flag.withDescription(sourceHelp),
    Flag.optional,
  ),
  expectedRevision: Flag.String("expected-revision").pipe(
    Flag.withDescription("Require this exact project revision"),
    Flag.optional,
  ),
};

export function selectedInput(
  source: Option.Option<"session" | "disk">,
  expectedRevision: Option.Option<string>,
): SnapshotSelection {
  return {
    ...(Option.isSome(source) && { source: source.value }),
    ...(Option.isSome(expectedRevision) && { expectedRevision: expectedRevision.value }),
  };
}

export const resolveSource = Effect.fn("Tools.resolveSource")(function* (
  root: string,
  source?: "disk" | "session",
) {
  if (source) return source;
  const session = yield* Effect.tryPromise({
    try: () => findSession(root),
    catch: (cause) => cause,
  });
  return session ? ("session" as const) : ("disk" as const);
});

const sessionInputs = Effect.fn("Tools.sessionInputs")(function* (
  host: ToolHost,
  expectedRevision?: string,
) {
  const session = yield* Effect.acquireRelease(
    openSession(host, { source: "session", pinUntilClose: true }),
    (active) => Effect.sync(() => active.close()),
  );
  return yield* Effect.tryPromise({
    try: () =>
      session.client.request({
        type: "snapshot",
        ...(expectedRevision !== undefined && { expectedRevision }),
      }),
    catch: (cause) => cause,
  });
}, Effect.scoped);

export const openSnapshot = Effect.fn("Tools.openSnapshot")(function* (
  host: ToolHost,
  selection: SnapshotSelection = {},
  options: { readonly frozen?: boolean; readonly overrides?: ProjectOverrides } = {},
): Effect.fn.Return<ProjectSnapshot, unknown, Scope.Scope> {
  const diskOnly = options.frozen;
  if (diskOnly && selection.source === "session") {
    return yield* new CliUsageError({
      message: "Release builds and frozen checks require --source disk",
    });
  }
  const { root } = yield* host.project.current;
  const { source, expectedRevision } = selection;
  const useSession = !diskOnly && (yield* resolveSource(root, source)) === "session";
  return yield* captureBuildInputs(
    root,
    useSession ? sessionInputs(host, expectedRevision) : undefined,
    {
      ...options,
      plugins: [licenses],
      ...(expectedRevision !== undefined && { expectedRevision }),
    },
  );
});

export const savedInputs = Effect.fn("Tools.savedInputs")(function* (
  host: ToolHost,
  selection: SnapshotSelection,
) {
  if (selection.source === "session") {
    return yield* new CliUsageError({ message: "Release builds require --source disk" });
  }
  const project = yield* host.project.current;
  return yield* Effect.try({
    try: () => savedBuildInputs(project, selection.expectedRevision),
    catch: (cause) => cause,
  });
});

export const receiptFields = {
  source: Schema.Literals(["session", "disk"]),
  revision: Schema.NonEmptyString,
  codeHash: Schema.NonEmptyString,
  contentHash: Schema.NonEmptyString,
  assetHash: Schema.NonEmptyString,
};

export const runFields = {
  ...receiptFields,
  target: Schema.Literals(["web-dev", "headless"]),
  seed: Schema.Int,
  launch: Schema.Json,
};

export function runReceipt(
  receipt: SnapshotReceipt,
  target: "headless" | "web-dev",
  seed?: number,
) {
  return { ...receipt, target, seed: seed ?? 1 };
}
