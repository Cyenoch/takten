import { BuildServiceKey, buildTools, type BuildServiceShape } from "@takten/build";
import { openSession, type AgentSession, type OpenSessionOptions } from "@takten/session";
import {
  createHostEffect,
  ProjectServiceKey,
  ServerServiceKey,
  type AnyToolPlugin,
  type EffectRouteHandler,
  type ListeningServer,
  type Project,
  type ToolHost,
} from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

/** Observe or delay specific requests on the test server before opening the editor. */
export function withEditorRoutes(
  host: ToolHost,
  routes: Readonly<Record<string, (next: EffectRouteHandler) => EffectRouteHandler>>,
): ToolHost {
  const { server } = host;
  return {
    ...host,
    server: {
      ...server,
      route: (path, handle, owner) => server.route(path, routes[path]?.(handle) ?? handle, owner),
    },
  };
}

export interface EditorTestHost {
  readonly host: ToolHost;
  readonly scope: Scope.Closeable;
  readonly openProject: (dir: string) => Promise<Project>;
  readonly currentProject: () => Promise<Project>;
  readonly build: () => Promise<BuildServiceShape>;
  readonly load: (plugin: AnyToolPlugin) => Promise<void>;
  readonly mount: <A, E>(
    effect: Effect.Effect<
      A,
      E,
      Scope.Scope | BuildServiceKey | ProjectServiceKey | ServerServiceKey
    >,
  ) => Promise<A>;
  readonly listen: (port?: number, hostname?: string) => Promise<ListeningServer>;
  readonly openSession: (options?: OpenSessionOptions) => Promise<AgentSession>;
  readonly dispose: () => Promise<void>;
}

/**
 * Creates a scoped `ToolHost` with `buildTools` preloaded (and optionally opens `dir`)
 * for editor server tests. Always call `dispose()` in `finally` / `afterEach`.
 */
export async function createEditorTestHost(dir?: string): Promise<EditorTestHost> {
  const scope = Effect.runSync(Scope.make());
  try {
    const host = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        if (dir !== undefined) yield* created.project.open(dir);
        return created;
      }).pipe(Scope.provide(scope)),
    );
    let disposed = false;
    return {
      host,
      scope,
      openProject: (targetDir) => Effect.runPromise(host.project.open(targetDir)),
      currentProject: () => Effect.runPromise(host.project.current),
      build: () => Effect.runPromise(host.service(BuildServiceKey)),
      load: (plugin) => Effect.runPromise(host.host.load({ plugin })),
      mount: (effect) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const build = yield* host.service(BuildServiceKey);
            const project = yield* host.service(ProjectServiceKey);
            const server = yield* host.service(ServerServiceKey);
            return yield* effect.pipe(
              Effect.provideService(BuildServiceKey, build),
              Effect.provideService(ProjectServiceKey, project),
              Effect.provideService(ServerServiceKey, server),
              Scope.provide(scope),
            );
          }),
        ),
      listen: (port = 0, hostname = "127.0.0.1") =>
        Effect.runPromise(host.server.listen({ port, hostname }).pipe(Scope.provide(scope))),
      openSession: (options) => Effect.runPromise(openSession(host, options)),
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await Effect.runPromise(Scope.close(scope, Exit.void));
      },
    };
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
}

/**
 * Installs temporary writable/configurable properties on `globalThis` and returns
 * a teardown callback that restores original descriptors or deletes newly added keys.
 */
export function installPatchedGlobals(patch: Readonly<Record<string, unknown>>): () => void {
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(patch)) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
  return () => {
    for (const [key, desc] of prev) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
}

/**
 * Runs `run` with temporary `globalThis` property overrides and restores original
 * descriptors (or deletes absent keys) when `run` finishes or throws.
 */
export function withPatchedGlobals<T>(patch: Readonly<Record<string, unknown>>, run: () => T): T {
  const restore = installPatchedGlobals(patch);
  try {
    const result = run();
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as unknown as PromiseLike<unknown>).then === "function"
    ) {
      return Promise.resolve(result).finally(restore) as T;
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}
