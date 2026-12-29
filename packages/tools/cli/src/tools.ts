import { buildTools } from "@takten/build";
import { createEditorCommand } from "@takten/editor";
import { releaseCommands } from "@takten/release";
import {
  createHostEffect,
  type AnyToolPlugin,
  type PluginHostError,
  type ToolHost,
} from "@takten/tools-host";
import { Effect, type Scope } from "effect";

import { adminCommand } from "./commands/admin";
import { applyCommand } from "./commands/apply";
import { auditCommand } from "./commands/audit";
import { buildCommand } from "./commands/build";
import { checkCommand } from "./commands/check";
import { devCommand } from "./commands/dev";
import { docsCommand } from "./commands/docs";
import { inspectionCommand } from "./commands/inspection";
import { mcpCommand } from "./commands/mcp";
import { migrateVfxCommand } from "./commands/migrateVfx";
import { vfxBakeCommand } from "./commands/vfxBake";
import { modelsCommand } from "./commands/models";
import { movieCommand } from "./commands/movie";
import { newCommand } from "./commands/new";
import { queryCommand } from "./commands/query";
import { replayCommand } from "./commands/replay";
import { replayInspectCommand } from "./commands/replayInspect";
import { runCommand } from "./commands/run";
import { screenshotCommand } from "./commands/screenshot";
import { scriptCommand } from "./commands/script";
import { servicesCommand } from "./commands/services";
import { typesCommand } from "./commands/types";
import { vfxInspectCommand } from "./commands/vfxInspect";

/** Everything `takten` can do before a project is open. */
export const builtinTools: readonly AnyToolPlugin[] = [
  ...buildTools,
  newCommand,
  adminCommand,
  devCommand,
  createEditorCommand((dir) =>
    Effect.gen(function* () {
      const { launchDesktop } = yield* Effect.promise(() => import("./desktop"));
      yield* launchDesktop(dir);
    }),
  ),
  buildCommand,
  runCommand,
  replayCommand,
  replayInspectCommand,
  screenshotCommand,
  movieCommand,
  checkCommand,
  auditCommand,
  typesCommand,
  vfxInspectCommand,
  migrateVfxCommand,
  vfxBakeCommand,
  docsCommand,
  applyCommand,
  inspectionCommand,
  modelsCommand,
  scriptCommand,
  queryCommand,
  mcpCommand,
  servicesCommand,
  ...releaseCommands,
];

/** Builds a scoped `ToolHost` loaded with all built-in engine plugins and commands. */
export function createToolsEffect(): Effect.Effect<ToolHost, PluginHostError, Scope.Scope> {
  return Effect.gen(function* () {
    const host = yield* createHostEffect();
    yield* host.host.loadAll(builtinTools.map((plugin) => ({ plugin })));
    return host;
  });
}
