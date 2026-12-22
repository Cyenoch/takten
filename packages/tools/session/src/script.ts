import { realpathSync } from "node:fs";
import { join } from "node:path";
import { bundleCode } from "@takten/build";
import { CommandError, FILE_COMMANDS, type Source } from "@takten/commands";
import { serializeDocument } from "@takten/scene";
import { resolveContainedFile, sha256Hex, type Project } from "@takten/tools-host";
import { Effect, Schema } from "effect";

import type { ProjectDocuments } from "./documents";
import { checkRevision, StaleRevisionError } from "./documents/snapshot";
import {
  maxScriptCommands as maxCommands,
  scriptCommands as commands,
  scriptInput,
  scriptPlan,
  type SessionRequest,
  type ScriptPlan,
} from "./protocol";

const maxBytes = 1024 * 1024;
const reply = Schema.Union([
  Schema.Struct({ result: Schema.String }),
  Schema.Struct({ error: Schema.String }),
]);

interface ScriptSnapshot {
  readonly revision: string;
  readonly files: Readonly<Record<string, string>>;
  readonly deleted: readonly string[];
}

function scriptError(script: string, cause: unknown) {
  return new CommandError({
    code: "INVALID_INPUT",
    message: `${script}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });
}

export const readScript = (
  project: Project,
  script: string,
  snapshot: ScriptSnapshot,
  trusted: boolean,
) =>
  Effect.tryPromise({
    try: async () => {
      if (!trusted) throw Error("Project scripts require explicit trust");
      Schema.decodeUnknownSync(scriptInput.fields.script)(script);
      const root = realpathSync(project.root);
      const { realPath } = resolveContainedFile(root, script);
      const files = new Map<string, Uint8Array>();
      for (const [path, text] of Object.entries(snapshot.files)) {
        if (/\.[cm]?[jt]sx?$|\.json$/.test(path))
          files.set(join(root, path), new TextEncoder().encode(text));
      }
      const bundle = await bundleCode(
        project,
        "headless",
        `export {default} from ${JSON.stringify(realPath)};`,
        {
          files,
          keepRead: true,
          splitting: false,
          sourceMaps: false,
        },
      );
      const deleted = new Set(snapshot.deleted.map((path) => join(root, path)));
      const hash = new Bun.CryptoHasher("sha256").update(root);
      // Bundled source maps and file comments are relative to the invoking tool's cwd.
      for (const path of [...bundle.inputs].sort()) {
        if (deleted.has(path)) throw Error(`Deleted dependency ${path}`);
        const bytes = files.get(path) ?? bundle.read.get(path);
        hash.update(
          JSON.stringify([path, [...(bundle.imports.get(path) ?? [])].sort(), bytes?.length]),
        );
        if (bytes) hash.update(bytes);
      }
      const code = await bundle.entry.text();
      return { code, sourceHash: hash.digest("hex") };
    },
    catch: (cause) => scriptError(script, cause),
  });

export const executeScript = Effect.fn("Script.execute")(function* (
  bundle: { readonly code: string },
  input: typeof scriptInput.Type,
  snapshot: ScriptSnapshot,
) {
  const { script, args = {}, seed } = input;
  const view = { revision: snapshot.revision, files: snapshot.files, args, seed };
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const capture = (cause: unknown) => scriptError(script, cause);
  const message = yield* Effect.acquireUseRelease(
    Effect.try({
      try: () =>
        Bun.spawn(
          [
            process.execPath,
            "--no-install",
            "--no-env-file",
            import.meta.resolveSync("./scriptWorker"),
          ],
          {
            cwd: import.meta.dir,
            env: {},
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            ipc: resolve,
            onDisconnect: () => resolve({ error: "Script worker stopped without a result" }),
          },
        ),
      catch: capture,
    }),
    (child) =>
      Effect.tryPromise({
        try: () => {
          child.send({ code: bundle.code, view, maxCommands, maxBytes });
          return promise;
        },
        catch: capture,
      }).pipe(
        Effect.timeoutOrElse({
          duration: 2000,
          orElse: () => Effect.fail(capture("Execution time exceeded 2 seconds")),
        }),
      ),
    (child) =>
      Effect.promise(async () => {
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
      }),
  );
  const response = yield* Schema.decodeUnknownEffect(reply)(message).pipe(Effect.mapError(capture));
  if ("error" in response) return yield* Effect.fail(capture(response.error));
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(commands))(response.result, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(capture));
});

type ScriptRequest = Extract<SessionRequest, { type: "scriptPreview" | "scriptApply" }>;

function planId(plan: ScriptPlan) {
  return sha256Hex(JSON.stringify({ ...plan, id: "" }));
}

/** Use the same document owner for preview, conditional commit and idempotent replay. */
export const runScript = Effect.fn("Script.run")(function* (
  project: Project,
  documents: ProjectDocuments,
  request: ScriptRequest,
  source: Source,
  assertInsideProject: (input: unknown, move: boolean) => void,
) {
  const input = request.type === "scriptApply" ? request.plan.input : request.input;
  const { script } = input;
  const expectedRevision = request.type === "scriptPreview" ? request.expectedRevision : undefined;
  const refused = (cause: unknown) =>
    cause instanceof CommandError
      ? new CommandError({ ...cause.toJSON(), message: `${script}: ${cause.message}` })
      : cause;
  const { snapshot, files } = yield* Effect.tryPromise({
    try: () =>
      documents.inspect(expectedRevision, (snapshot, _parsed, view) => {
        const files: Record<string, string> = {};
        if (request.type === "scriptPreview") {
          for (const [file, doc] of view.documents)
            files[file] = serializeDocument(doc, file, view.registry);
          for (const [file, data] of view.data) files[file] = view.kindOf(file)!.serialize(data);
        }
        return { snapshot, files };
      }),
    catch: refused,
  });
  const stale = (reason: string) => new StaleRevisionError(snapshot.revision, [script], reason);
  if (request.type === "scriptApply") {
    const { plan } = request;
    if (plan.id !== planId(plan))
      return yield* scriptError(script, "Reviewed input or command batch changed");
    if (plan.source !== snapshot.source) return yield* Effect.fail(stale("Project source changed"));
  }
  const bundle = yield* readScript(project, script, snapshot, true).pipe(
    Effect.mapError((error) =>
      request.type === "scriptApply"
        ? stale(`Script or dependency unavailable: ${error.message}`)
        : error,
    ),
  );
  const label = `Script ${script}`;
  const validate = (calls: typeof commands.Type) => {
    for (const call of calls) assertInsideProject(call.input, FILE_COMMANDS.has(call.name));
  };
  if (request.type === "scriptApply") {
    const { plan } = request;
    return yield* Effect.tryPromise({
      try: async () => {
        if (plan.sourceHash !== bundle.sourceHash) throw stale("Script or dependency changed");
        if (!plan.commands.length) {
          checkRevision(snapshot.revision, plan.revision);
          return {
            source: plan.source,
            revision: plan.revision,
            baseRevision: plan.revision,
            operation: plan.id,
            changed: [],
            unsaved: [],
            moved: [],
          };
        }
        validate(plan.commands);
        return documents.edit(
          {
            type: "edit",
            label,
            commands: plan.commands,
            expectedRevision: plan.revision,
            idempotencyKey: plan.id,
          },
          source,
        );
      },
      catch: refused,
    });
  }
  const calls = yield* executeScript(bundle, input, { ...snapshot, files });
  return yield* Effect.tryPromise({
    try: async () => {
      validate(calls);
      const { revision, source: origin } = snapshot;
      const batch = await documents.inspect(revision, (_identity, _parsed, view) =>
        view.planScript(calls, source, input.replace ?? []),
      );
      const reviewed = Schema.decodeUnknownSync(commands)(batch.commands, {
        onExcessProperty: "error",
      });
      const preview = reviewed.length
        ? await documents.edit(
            { type: "preview", label, commands: reviewed, expectedRevision: revision },
            source,
          )
        : undefined;
      const plan = Schema.decodeUnknownSync(scriptPlan)({
        input,
        revision,
        source: origin,
        sourceHash: bundle.sourceHash,
        id: "0".repeat(64),
        ...batch,
        commands: reviewed,
        affectedFiles: preview && "ops" in preview ? preview.affectedFiles : [],
        paths:
          preview && "ops" in preview ? preview.ops.map(({ file, path }) => ({ file, path })) : [],
      });
      if (Buffer.byteLength(JSON.stringify(plan)) > maxBytes)
        throw new CommandError({
          code: "INVALID_INPUT",
          message: `Plan exceeds ${maxBytes} bytes`,
        });
      return { ...plan, id: planId(plan) };
    },
    catch: (cause) => (Schema.isSchemaError(cause) ? scriptError(script, cause) : refused(cause)),
  });
});
