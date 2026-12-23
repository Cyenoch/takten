import { join } from "node:path";
import {
  BuildServiceKey,
  captureBuildInputs,
  resolveAllTargetOverrides,
  resolveAssetsForTarget,
  savedBuildInputs,
  scanAssets,
  validateTargetOverrides,
} from "@takten/build";
import { parseData, readerKind } from "@takten/commands";
import { findSession, lockProjectEffect, ProjectFiles } from "@takten/session";
import {
  CliRegistryService,
  definePlugin,
  jsonFlag,
  loadProject,
  optionalDirArg,
  PLATFORM_TARGETS,
  problemFile,
  ProblemError,
  reserveStdout,
  type Project,
  type Replaced,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Command } from "effect/cli";
import { answer } from "../answer";

// Only the envelope changes. The build checks each staged document with its real dependencies.
const composition = readerKind({
  suffix: ".vfx.json",
  read(root) {
    if (root.at("formatVersion").integer(1, 2) === 1) root.only("formatVersion", "space", "layers");
  },
});

function plan(project: Project, disk: ProjectFiles) {
  const inputs = savedBuildInputs(project);
  const base = scanAssets(project);
  const problems = validateTargetOverrides(project, new Set(base.map(({ path }) => path)));
  if (problems.length) throw new ProblemError("[migrate-vfx] invalid asset overrides", problems);
  const overrides = resolveAllTargetOverrides(project);
  const targets = PLATFORM_TARGETS.filter((target) => overrides[target]);
  const assets = [
    ...base,
    ...targets.flatMap((target) => resolveAssetsForTarget(project, target, base)),
  ];
  const paths = new Set(
    assets
      .filter((asset) => asset.path.endsWith(composition.suffix))
      .map((asset) => problemFile(project, asset.file)),
  );
  const changes = [];
  for (const path of [...paths].sort()) {
    const before = disk.read(path);
    if (before === null) throw new Error(`[migrate-vfx] missing input ${path}`);
    const doc = parseData(composition, before, path);
    if ("formatVersion" in doc && doc.formatVersion === 2) continue;
    const after = composition.serialize({ ...doc, formatVersion: 2 });
    changes.push({ path, before, after });
  }
  return { inputs, changes, targets, disk };
}

async function publish({ inputs, changes, disk }: ReturnType<typeof plan>) {
  if (await findSession(disk.root))
    throw new Error("[migrate-vfx] save and close the Editor before migrating this project");
  inputs.verify();
  const originals: Replaced[] = [];
  try {
    for (const { path, before, after } of changes) {
      originals.push(await disk.exchange(path, after, before));
      inputs.recordImport({ file: join(disk.root, path), content: after });
    }
    inputs.verify();
  } catch (cause) {
    const failures: unknown[] = [];
    for (const original of originals.reverse()) {
      try {
        await original.restore();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError(
        [cause, ...failures],
        `[migrate-vfx] rollback failed: ${failures.join(", ")}`,
      );
    throw cause;
  }
  await Promise.all(originals.map((original) => original.discard()));
}

const migrate = Effect.fn("CLI.migrateVfx")(function* (dir: string) {
  const disk = yield* Effect.tryPromise({
    try: () => ProjectFiles.open(dir),
    catch: (cause) => cause,
  });
  const project = yield* Effect.tryPromise({
    try: () => loadProject(disk.root),
    catch: (cause) => cause,
  });
  const batch = yield* Effect.try({ try: () => plan(project, disk), catch: (cause) => cause });
  if (!batch.changes.length) return [];
  const revision = batch.inputs.receipt.revision;
  const snapshot = yield* captureBuildInputs(
    disk.root,
    Effect.succeed({
      source: "disk" as const,
      revision,
      diskRevision: revision,
      files: Object.fromEntries(batch.changes.map(({ path, after }) => [path, after])),
      deleted: [],
    }),
  );
  const build = yield* snapshot.host.service(BuildServiceKey);
  yield* build.generate();
  for (const target of batch.targets) yield* build.generate(undefined, target);

  yield* Effect.acquireUseRelease(
    lockProjectEffect(disk.root),
    () =>
      Effect.uninterruptible(
        Effect.tryPromise({ try: () => publish(batch), catch: (cause) => cause }),
      ),
    (unlock) => Effect.sync(unlock),
  );
  return batch.changes.map(({ path }) => path);
}, Effect.scoped);

export const migrateVfxCommand = definePlugin({
  name: "command-migrate-vfx",
  requires: [CliRegistryService],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const command = Command.make(
          "migrate-vfx",
          { dir: optionalDirArg(), json: jsonFlag },
          ({ dir, json }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const changed = yield* migrate(Option.getOrElse(dir, () => "."));
              answer(print, json, { problems: [], result: { changed } }, [
                `Upgraded ${changed.length} visual effects to v2.`,
                ...changed,
              ]);
            }),
        ).pipe(Command.withDescription("upgrade saved .vfx.json compositions to version 2"));
        yield* cli.register(command, "command-migrate-vfx");
      }),
    ),
});
