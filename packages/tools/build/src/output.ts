import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isServerTarget,
  platformOf,
  ProblemError,
  type Problem,
  type ServerTarget,
  type Target,
} from "@takten/tools-host";
import {
  publishOutput,
  verifyOutputDestination,
  type OwnershipMark,
} from "@takten/tools-host/publish";
import { Effect } from "effect";

import type { RemoteFile } from "./assets";
import { addRemoteFiles, dropRemoteFiles, remoteFolder } from "./remoteFolder";

/** Written into every build, so a later build can tell its own output from a folder it must not delete. */
export const buildMark = (target: Target | ServerTarget): string =>
  `Built with @takten/build for ${target}`;

/** The file that carries `buildMark`. */
export function markedFile(target: Target | ServerTarget): string {
  if (isServerTarget(target)) return "server.json";
  if (target === "cloudflare") return "cloudflare.json";
  const platform = platformOf(target);
  if (platform === "web") return "index.html";
  if (platform === "native") return "native.json";
  return "project.config.json";
}

const ownershipFor = (target: Target | ServerTarget): OwnershipMark => ({
  file: markedFile(target),
  marker: buildMark(target),
});

const wrapPublishError = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, Error> =>
  Effect.mapError(effect, (cause) =>
    cause instanceof ProblemError
      ? cause
      : new Error(`[build] ${cause instanceof Error ? cause.message : String(cause)}`, { cause }),
  );

/**
 * Runs a cancellable staging callback inside an uninterruptible release barrier so that on fiber
 * interruption, the `AbortSignal` is tripped and any already-started Promise settles completely
 * BEFORE enclosing `Scope` finalizers delete the staging directory.
 */
export function runCancellablePromise<A, E = unknown>(
  run: (signal: AbortSignal) => Promise<A>,
  onError: (cause: unknown) => E,
  parentSignal?: AbortSignal,
): Effect.Effect<A, E> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const controller = new AbortController();
      const onParentAbort = () => controller.abort(parentSignal?.reason);
      if (parentSignal !== undefined) {
        if (parentSignal.aborted) {
          controller.abort(parentSignal.reason);
        } else {
          parentSignal.addEventListener("abort", onParentAbort, { once: true });
        }
      }
      const promise = run(controller.signal);
      // Prevent unhandledRejection when interruption occurs before `promise` rejects.
      void promise.then(
        () => {},
        () => {},
      );
      return yield* restore(
        Effect.tryPromise({
          try: () => promise,
          catch: onError,
        }),
      ).pipe(
        Effect.onInterrupt(() =>
          Effect.suspend(() => {
            controller.abort();
            return Effect.promise(() =>
              promise.then(
                () => {},
                () => {},
              ),
            );
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            parentSignal?.removeEventListener("abort", onParentAbort);
          }),
        ),
      );
    }),
  );
}

/**
 * Runs `write` in a private staging folder and puts its result in place of `outDir`, which static hosts and the
 * mini-game developer tools read directly. On macOS and Linux that is one atomic exchange; on Windows the old build
 * moves aside first, so `outDir` is missing for the moment between two renames. A failed build never touches `outDir`.
 *
 * The files for the game's server go to `remoteFolder(outDir)` under the same lease: added before the new build is in
 * place, and those that only earlier builds used removed after. Once the new build is in place this resolves: what
 * could not be removed then is a warning of the build, with the paths.
 */
export function replaceOutput<
  T extends { readonly remote: readonly RemoteFile[]; readonly warnings: readonly Problem[] },
  E = unknown,
  R = never,
>(
  outDir: string,
  target: Target | ServerTarget,
  write: (stagingDir: string, signal: AbortSignal) => Promise<T> | Effect.Effect<T, E, R>,
  options?: { readonly verifyInputs?: () => void },
): Effect.Effect<T, E | Error, R> {
  return Effect.scoped(
    Effect.gen(function* () {
      const ownership = ownershipFor(target);
      yield* wrapPublishError(verifyOutputDestination(outDir, ownership));

      // Build inside a private temp container in `tmpdir()` (never under `dirname(outDir)` before fd lock),
      // with mode 0755 on the inner output folder so web servers running as another user can read published files.
      const tempContainer = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(tmpdir(), "engine-build-stage-")),
          catch: (cause) =>
            new Error(
              `[build] cannot create staging folder: ${cause instanceof Error ? cause.message : String(cause)}`,
              { cause },
            ),
        }),
        (dir) =>
          Effect.promise(() => rm(dir, { recursive: true, force: true })).pipe(Effect.ignore),
      );
      const staging = join(tempContainer, "out");
      yield* Effect.tryPromise({
        try: async () => {
          await mkdir(staging, { mode: 0o755 });
          if (process.platform !== "win32") await chmod(staging, 0o755);
        },
        catch: (cause) =>
          new Error(
            `[build] cannot prepare staging folder: ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause },
          ),
      });

      const result: T = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const controller = new AbortController();
          const work = write(staging, controller.signal);
          if (Effect.isEffect(work)) {
            return yield* restore(work).pipe(
              Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
            );
          }
          // Prevent unhandledRejection when interruption occurs before `work` rejects.
          void work.then(
            () => {},
            () => {},
          );
          return yield* restore(
            Effect.tryPromise({
              try: () => work,
              catch: (cause) => cause as E,
            }),
          ).pipe(
            Effect.onInterrupt(() =>
              Effect.suspend(() => {
                controller.abort();
                return Effect.promise(() =>
                  work.then(
                    () => {},
                    () => {},
                  ),
                );
              }),
            ),
          );
        }),
      );

      const stuck = yield* wrapPublishError(
        publishOutput(
          { from: staging, to: outDir, ownership },
          {
            beforeCommit: (place) =>
              Effect.gen(function* () {
                if (options?.verifyInputs) {
                  yield* Effect.try({
                    try: options.verifyInputs,
                    catch: (cause) =>
                      cause instanceof Error ? cause : new Error(String(cause), { cause }),
                  });
                }
                yield* addRemoteFiles(place, result.remote);
              }),
            afterCommit: (place) => dropRemoteFiles(place, result.remote),
          },
        ),
      );
      if (!stuck || stuck.length === 0) return result;
      const list = stuck.map(({ path, cause }) => `${path}: ${String(cause)}`).join("\n");
      const warning: Problem = {
        severity: "warning",
        code: "remote-files",
        target,
        message: `the new build is published in ${outDir}, but these files of earlier builds in ${remoteFolder(outDir)} could not be cleaned up, and the next build tries again:\n${list}`,
      };
      return { ...result, warnings: [...result.warnings, warning] };
    }),
  );
}
