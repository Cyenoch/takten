import { Effect, Semaphore } from "effect";

import { downloadError, type DownloadError, type DownloadProblem } from "../downloadError";
import type { PlatformFileStore } from "../types";
import type { HostCallbacks, HostDirectoryStat, MiniGameHost } from "./api";
import { hostCall } from "./files";

/** Douyin's cap. WeChat's is higher, and lets the rest wait by itself. */
const MAX_DOWNLOADS = 5;

const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

export function createFileStore({ api, name: host, userFolder }: MiniGameHost): PlatformFileStore {
  const folderOf = () => `${userFolder()}/engine-files`;
  const downloadSemaphore = Semaphore.makeUnsafe(MAX_DOWNLOADS);
  const pathOf = (name: string) => `${folderOf()}/${name}`;

  const call = <T>(
    problem: DownloadProblem,
    what: string,
    run: (callbacks: HostCallbacks<T>) => void,
  ): Effect.Effect<T, DownloadError> =>
    hostCall<T, DownloadError>(`[platform/${host}] ${what}`, run, (detail) =>
      downloadError(problem, detail),
    );

  return {
    list: Effect.fn("Platform.fileStore.list")(function* () {
      const folder = folderOf();
      const files = api.getFileSystemManager();
      const exists = yield* Effect.callback<boolean>((resume) => {
        files.access({
          path: folder,
          success: () => resume(Effect.succeed(true)),
          fail: () => resume(Effect.succeed(false)),
        });
      });
      if (!exists) {
        yield* call("storage", `mkdir ${folder}`, (callbacks) =>
          files.mkdir({ dirPath: folder, recursive: true, ...callbacks }),
        );
        return new Map<string, number>();
      }
      const { stats } = yield* call<HostDirectoryStat>("storage", `stat ${folder}`, (callbacks) =>
        files.stat({ path: folder, recursive: true, ...callbacks }),
      );
      const sizes = new Map<string, number>();
      if ("isFile" in stats) {
        if (stats.isFile()) {
          return yield* downloadError(
            "storage",
            `[platform/${host}] expected directory at ${folder}`,
          );
        }
        return sizes;
      }
      for (const entry of stats) {
        const stat = "stats" in entry ? entry.stats : entry.stat;
        if (stat.isFile()) sizes.set(fileName(entry.path), stat.size);
      }
      return sizes;
    }),
    download: Effect.fn("Platform.fileStore.download")((url, onProgress) =>
      downloadSemaphore.withPermits(1)(
        call<{ tempFilePath: string; statusCode: number }>(
          "network",
          `download ${url}`,
          (callbacks) => {
            const task = api.downloadFile({ url, ...callbacks });
            if (onProgress) {
              task?.onProgressUpdate(({ totalBytesWritten }) => onProgress(totalBytesWritten));
            }
          },
        ).pipe(
          Effect.map(({ tempFilePath, statusCode }) => ({
            path: tempFilePath,
            status: statusCode,
          })),
        ),
      ),
    ),
    keep: Effect.fn("Platform.fileStore.keep")((path, name) =>
      call("storage", `keep ${name}`, (callbacks) =>
        api
          .getFileSystemManager()
          .saveFile({ tempFilePath: path, filePath: pathOf(name), ...callbacks }),
      ).pipe(Effect.asVoid),
    ),
    remove: Effect.fn("Platform.fileStore.remove")((name) =>
      call("storage", `remove ${name}`, (callbacks) =>
        api.getFileSystemManager().unlink({ filePath: pathOf(name), ...callbacks }),
      ).pipe(Effect.asVoid),
    ),
    path: pathOf,
  };
}
