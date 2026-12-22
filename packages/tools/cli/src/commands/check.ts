import { AssetsServiceKey, AuditServiceKey, BuildServiceKey } from "@takten/build";
import {
  CliExitError,
  CliRegistryService,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  remoteUrlFlag,
  reserveStdout,
  resolveCliProjectOverrides,
  ToolHostKey,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Command, Flag } from "effect/cli";

import {
  openSnapshot,
  resolveSource,
  savedInputs,
  selectedInput,
  snapshotFlags,
} from "../snapshot";
import { answer, nextActionsForProblems, splitGlobPatterns, summarizeProblems } from "../answer";
import { checkProject } from "../checkProject";
import { quoteShellArg } from "./new";

export const checkCommand = definePlugin({
  name: "command-check",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey, AuditServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "check",
          {
            ...snapshotFlags,
            dir: optionalDirArg(),
            remoteUrl: remoteUrlFlag,
            frozen: Flag.Boolean("frozen").pipe(
              Flag.withDescription(
                "Check saved files only. Fail if .takten generated types are out of date.",
              ),
              Flag.withDefault(false),
            ),
            ignoreUnusedAssets: Flag.atLeast(Flag.String("ignore-unused-assets"), 0).pipe(
              Flag.withDescription(
                "Asset glob(s) to ignore in unused-asset checks (repeatable or comma-separated)",
              ),
            ),
            json: jsonFlag,
          },
          ({ source, expectedRevision, dir, remoteUrl, frozen, ignoreUnusedAssets, json }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const overrides = yield* resolveCliProjectOverrides({ remoteUrl });
              const project = yield* host.project.open(
                Option.getOrElse(dir, () => "."),
                overrides !== undefined ? { overrides } : undefined,
              );
              const selection = selectedInput(source, expectedRevision);
              const selected = frozen
                ? selection
                : { ...selection, source: yield* resolveSource(project.root, selection.source) };
              // Standalone check also maintains local type declarations for subsequent tsc runs.
              const localTypes =
                !frozen &&
                Option.isNone(source) &&
                Option.isNone(expectedRevision) &&
                selected.source === "disk";
              const view = localTypes
                ? { host, ...(yield* savedInputs(host, selected)) }
                : yield* openSnapshot(host, selected, { frozen, overrides });
              const problems = yield* checkProject(view.host, {
                frozenTypes: frozen,
                ignoreUnusedAssets: splitGlobPatterns(ignoreUnusedAssets),
              });
              if ("verify" in view)
                yield* Effect.try({ try: view.verify, catch: (cause) => cause });
              const projectDir = Option.getOrElse(dir, () => ".");
              const suffix = projectDir === "." ? "" : ` ${quoteShellArg(projectDir)}`;
              const next_actions = json
                ? problems.some((p) => p.severity === "error")
                  ? nextActionsForProblems(["check", projectDir], problems)
                  : [
                      {
                        command: `takten run${suffix} --steps 60 --json`,
                        description: "Run headless simulation steps and verify deterministic hash",
                      },
                      {
                        command: `takten build${suffix} --target web --json`,
                        description: "Produce a web release build",
                      },
                    ]
                : undefined;
              const code = answer(
                print,
                json,
                {
                  problems,
                  ...(json
                    ? { result: { ...view.receipt, frozen, summary: summarizeProblems(problems) } }
                    : {}),
                  ...(next_actions !== undefined ? { next_actions } : {}),
                },
                [],
                { structured: true },
              );
              if (code !== 0) return yield* new CliExitError({ code, message: "" });
            }).pipe(Effect.scoped),
        ).pipe(
          Command.withDescription(
            "types, scenes, assets, sizes and recordings, without writing a build",
          ),
        );

        yield* cli.register(command, "command-check");
      }),
    ),
});
