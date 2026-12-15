import {
  ProjectServiceKey,
  ServerServiceKey,
  type ProjectServiceShape,
  type ServerServiceShape,
  type ToolHost,
  type ToolHostProject,
} from "@takten/tools-host";
import { Effect } from "effect";

import { AssetsServiceKey, type AssetsServiceShape } from "./assets";
import { BuildServiceKey, type BuildServiceShape } from "./build";

export interface BuildServices {
  readonly project: ProjectServiceShape | ToolHostProject;
  readonly assets: AssetsServiceShape;
  readonly build: BuildServiceShape;
}

export interface DevServerServices extends BuildServices {
  readonly server: ServerServiceShape;
}

function isToolHost(input: ToolHost | BuildServices): input is ToolHost {
  return "service" in input && "host" in input;
}

export function resolveBuildServices(
  input: ToolHost | BuildServices,
): Effect.Effect<BuildServices> {
  if (!isToolHost(input)) return Effect.succeed(input);
  return Effect.gen(function* () {
    const assets = yield* input.service(AssetsServiceKey);
    const build = yield* input.service(BuildServiceKey);
    return { project: input.project, assets, build };
  });
}

export function resolveDevServerServices(
  input: ToolHost | DevServerServices,
): Effect.Effect<DevServerServices> {
  if (!isToolHost(input)) return Effect.succeed(input);
  return Effect.gen(function* () {
    const assets = yield* input.service(AssetsServiceKey);
    const build = yield* input.service(BuildServiceKey);
    return { project: input.project, assets, build, server: input.server };
  });
}

export const ambientBuildServices: Effect.Effect<
  BuildServices,
  never,
  ProjectServiceKey | AssetsServiceKey | BuildServiceKey
> = Effect.gen(function* () {
  const project = yield* ProjectServiceKey;
  const assets = yield* AssetsServiceKey;
  const build = yield* BuildServiceKey;
  return { project, assets, build };
});

export const ambientDevServerServices: Effect.Effect<
  DevServerServices,
  never,
  ProjectServiceKey | AssetsServiceKey | BuildServiceKey | ServerServiceKey
> = Effect.gen(function* () {
  const base = yield* ambientBuildServices;
  const server = yield* ServerServiceKey;
  return { ...base, server };
});
