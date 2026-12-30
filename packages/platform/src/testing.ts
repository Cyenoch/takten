import { Context, Effect, Layer, Scope } from "effect";

import { PlatformError } from "./errors";
import { browserSocket, createSocket } from "./socket";
import { Platform, type SocketOptions } from "./types";
import {
  Headless,
  headlessPlatform,
  type HeadlessOptions,
  type HeadlessPlatform,
} from "./headless";

export { createMiniGameHttp, type MiniGameHttp } from "./minigame/http";
export type { HostRequest, MiniGameApi, MiniGameHost } from "./minigame/api";

/** Use the host's WebSocket against a real test server with the normal event and shutdown rules. */
export function connectTestSocket(url: string, { protocols = [] }: SocketOptions = {}) {
  return Effect.acquireRelease(
    Effect.sync(() => createSocket(url, browserSocket(url, protocols))),
    (socket) => Effect.sync(() => socket.shutdown()),
  );
}

/** An isolated headless platform for loopback integration tests. */
export function loopbackPlatform() {
  return Layer.effect(
    Platform,
    Effect.map(Platform, (base) => ({ ...base, connectSocket: connectTestSocket })),
  ).pipe(Layer.provide(headlessPlatform()));
}

// Non-literal specifiers keep `tsconfig.games.json` (`types: []`) green when other test helpers import this module.
const FS_PROMISES_MODULE: string = "node:fs/promises";
const PATH_MODULE: string = "node:path";

interface NodeFsPromises {
  readFile(path: string, encoding: "utf8"): Promise<string>;
}

interface NodePath {
  isAbsolute(path: string): boolean;
  relative(from: string, to: string): string;
  resolve(...paths: string[]): string;
}

/** Disk-backed `DataFiles`-compatible reader for headless tests. */
export interface DiskDataFilesPlatform {
  readonly rootDir: string;
  readonly fetchText: (path: string) => Effect.Effect<string, PlatformError>;
}

/**
 * Builds a disk-backed `DataFiles` platform helper for headless tests (e.g. `particlesPlugin({ platform })`),
 * resolving relative asset paths inside `rootDir` and failing with explicit path-scoped `PlatformError`s.
 */
export function createDiskDataFilesPlatform(rootDir: string): DiskDataFilesPlatform {
  if (typeof rootDir !== "string" || rootDir.trim() === "") {
    throw new Error("[platform/testing] createDiskDataFilesPlatform requires a non-empty rootDir");
  }
  return {
    rootDir,
    fetchText: (assetPath: string) =>
      Effect.tryPromise({
        try: async () => {
          const [{ readFile }, { isAbsolute, relative, resolve }] = await Promise.all([
            import(FS_PROMISES_MODULE) as Promise<NodeFsPromises>,
            import(PATH_MODULE) as Promise<NodePath>,
          ]);
          const resolvedRoot = resolve(rootDir);
          const normalized = assetPath.trim();
          if (normalized === "") {
            throw new PlatformError({
              detail: `[platform/testing] cannot read empty asset path from "${resolvedRoot}"`,
              reason: "io",
            });
          }
          const trimmed = normalized.replace(/^\/+/, "");
          const filePath = resolve(resolvedRoot, trimmed);
          const rel = relative(resolvedRoot, filePath);
          if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
            throw new PlatformError({
              detail: `[platform/testing] asset path "${assetPath}" escapes root directory "${resolvedRoot}"`,
              reason: "io",
            });
          }
          try {
            return await readFile(filePath, "utf8");
          } catch (cause) {
            throw new PlatformError({
              detail: `[platform/testing] failed to read "${assetPath}" at "${filePath}": ${cause instanceof Error ? cause.message : String(cause)}`,
              reason: "io",
              cause,
            });
          }
        },
        catch: (cause) =>
          cause instanceof PlatformError
            ? cause
            : new PlatformError({
                detail: `[platform/testing] failed to read "${assetPath}" from "${rootDir}": ${cause instanceof Error ? cause.message : String(cause)}`,
                reason: "io",
                cause,
              }),
      }),
  };
}

/** Builds a `HeadlessPlatform` synchronously for unit tests. */
export function headlessForTests(
  options?: HeadlessOptions,
  scope: Scope.Scope = Scope.makeUnsafe(),
): HeadlessPlatform {
  const ctx = Effect.runSync(Layer.buildWithScope(headlessPlatform(options), scope));
  return Context.get(ctx, Headless);
}
