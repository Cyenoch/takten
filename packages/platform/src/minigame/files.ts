import { Cache, Duration, Effect, Exit } from "effect";

import { DownloadError, downloadError, statusError } from "../downloadError";
import { FontError, PlatformError, WasmError } from "../errors";
import { retryDownload, type RetrySignals } from "../retries";
import type { FontDescriptors, LoadedImage, SubpackageProgress } from "../types";
import type { HostCallbacks, MiniGameHost } from "./api";
import type { MiniGameHttp } from "./http";

export interface MiniGameFiles {
  loadFont(
    path: string,
    family: string,
    descriptors?: FontDescriptors,
  ): Effect.Effect<string, DownloadError | FontError>;
  loadSubpackage(
    name: string,
    onProgress?: (progress: SubpackageProgress) => void,
  ): Effect.Effect<void, DownloadError>;
  loadImage(url: string): Effect.Effect<LoadedImage, DownloadError | PlatformError>;
  fetchBytes(url: string): Effect.Effect<Uint8Array<ArrayBuffer>, DownloadError | PlatformError>;
  fetchText(url: string): Effect.Effect<string, DownloadError | PlatformError>;
  loadWasm(
    path: string,
    imports?: WebAssembly.Imports,
  ): Effect.Effect<WebAssembly.Instance, DownloadError | WasmError>;
}

/** Turns a `success` / `fail` call into an Effect; `what` names the call in the error. */
export function hostCall<T, E>(
  what: string,
  run: (callbacks: HostCallbacks<T>) => void,
  onFail: (message: string) => E,
): Effect.Effect<T, E> {
  return Effect.callback<T, E>((resume) => {
    try {
      run({
        success: (value) => resume(Effect.succeed(value)),
        fail: ({ errMsg }) => resume(Effect.fail(onFail(`${what}: ${errMsg}`))),
      });
    } catch (cause) {
      resume(
        Effect.fail(onFail(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`)),
      );
    }
  });
}

/** WeChat's developer tools have the files of the device at `http://usr/` and `http://tmp/`. */
const isRemote = (url: string) => /^https?:\/\/(?!(?:usr|tmp)\/)/i.test(url);

/** A URL of any scheme (including `wxfile:` / `ttfile:` downloads), `//host/...` or `../...`. */
const isOutsidePackage = (path: string) => /^(?:[a-z][a-z\d+.-]*:|\/\/|\.\.\/)/i.test(path);

/** Package files are addressed from the package root without a leading "/" or "./". */
export const localPath = (url: string) => (isRemote(url) ? url : url.replace(/^(?:\.?\/)+/, ""));

export const createFiles = (
  host: MiniGameHost,
  signals: RetrySignals,
  http: MiniGameHttp,
): Effect.Effect<MiniGameFiles> =>
  Effect.gen(function* () {
    const { api } = host;
    const tag = `[platform/${host.name}]`;
    const progressListeners = new Map<string, Set<(p: SubpackageProgress) => void>>();

    const request = (
      url: string,
      responseType: "arraybuffer" | "text",
    ): Effect.Effect<ArrayBuffer | string, DownloadError> =>
      Effect.gen(function* () {
        const what = `${tag} GET ${url}`;
        const { statusCode, data } = yield* http
          .send({ url, method: "GET", responseType })
          .pipe(
            Effect.mapError((error) =>
              error instanceof DownloadError ? error : downloadError("network", error.message),
            ),
          );
        if (statusCode < 200 || statusCode > 299) {
          return yield* statusError(what, statusCode);
        }
        return data;
      });

    const readFile = (
      url: string,
      encoding?: "utf8",
    ): Effect.Effect<ArrayBuffer | string, PlatformError> => {
      const filePath = localPath(url);
      return hostCall<{ data: ArrayBuffer | string }, PlatformError>(
        `${tag} read ${filePath}`,
        (callbacks) =>
          api
            .getFileSystemManager()
            .readFile({ filePath, ...(encoding && { encoding }), ...callbacks }),
        (detail) => new PlatformError({ detail }),
      ).pipe(Effect.map(({ data }) => data));
    };

    const decodeImage = (url: string): Effect.Effect<LoadedImage, PlatformError> =>
      Effect.callback<LoadedImage, PlatformError>((resume) => {
        const image = api.createImage();
        const loaded = () =>
          resume(Effect.succeed({ width: image.width, height: image.height, source: image }));
        const failed = () =>
          resume(Effect.fail(new PlatformError({ detail: `${tag} cannot load image ${url}` })));
        // Douyin documents only the listener form, WeChat only the properties.
        if (typeof image.addEventListener === "function") {
          image.addEventListener("load", loaded);
          image.addEventListener("error", failed);
        } else {
          image.onload = loaded;
          image.onerror = failed;
        }
        image.src = localPath(url);
      });

    const subpackageCache = yield* Cache.makeWith<string, void, DownloadError>(
      (name) =>
        Effect.suspend(() => {
          let total = 0;
          const report = (progress: SubpackageProgress) => {
            total = progress.total;
            const set = progressListeners.get(name);
            if (set) for (const listener of set) listener(progress);
          };
          const attempt = Effect.callback<void, DownloadError>((resume) => {
            const task = api.loadSubpackage({
              name,
              success: () => resume(Effect.void),
              // Hosts do not say why. The build checks the names, so what is left is the download.
              fail: ({ errMsg }) =>
                resume(
                  Effect.fail(downloadError("network", `${tag} loadSubpackage ${name}: ${errMsg}`)),
                ),
            });
            task?.onProgressUpdate((p) =>
              report({ loaded: p.totalBytesWritten, total: p.totalBytesExpectedToWrite }),
            );
          });
          return retryDownload(attempt, {
            signals,
            onFailure: (error) => report({ loaded: 0, total, problem: error }),
          });
        }),
      {
        capacity: Infinity,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      },
    );

    return {
      loadSubpackage: Effect.fn("Platform.loadSubpackage")(function* (name, onProgress) {
        if (!onProgress) {
          return yield* Cache.get(subpackageCache, name);
        }
        let set = progressListeners.get(name);
        if (!set) {
          set = new Set();
          progressListeners.set(name, set);
        }
        set.add(onProgress);
        return yield* Cache.get(subpackageCache, name).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              set.delete(onProgress);
              if (set.size === 0) progressListeners.delete(name);
            }),
          ),
        );
      }),
      loadFont: Effect.fn("Platform.loadFont")(function* (path, _family, descriptors) {
        if (descriptors?.variationSettings || descriptors?.featureSettings) {
          return yield* new FontError({
            path,
            detail: `${tag} cannot load font ${path}: this platform cannot set font axes or features`,
          });
        }
        // Package paths and downloaded files (`wxfile://`, `ttfile://`) load; URLs need downloading first.
        if (isRemote(path)) {
          return yield* new FontError({
            path,
            detail: `${tag} cannot load font ${path}: download it first`,
          });
        }
        return yield* Effect.try({
          try: () => api.loadFont(localPath(path)),
          catch: (cause) =>
            new FontError({
              path,
              detail: `${tag} cannot load font ${path}`,
              cause,
            }),
        }).pipe(
          Effect.flatMap((family) =>
            family
              ? Effect.succeed(family)
              : Effect.fail(new FontError({ path, detail: `${tag} cannot load font ${path}` })),
          ),
        );
      }),
      loadImage: Effect.fn("Platform.loadImage")(function* (url) {
        const direct = yield* Effect.exit(decodeImage(url));
        if (direct._tag === "Success") return direct.value;
        if (!isRemote(url)) return yield* Effect.failCause(direct.cause);
        // Whether the network, the server or the file is at fault, only a request tells.
        yield* request(url, "arraybuffer");
        return yield* decodeImage(url);
      }),
      fetchBytes: Effect.fn("Platform.fetchBytes")(function* (url) {
        const data = yield* isRemote(url) ? request(url, "arraybuffer") : readFile(url);
        return new Uint8Array(data as ArrayBuffer);
      }),
      // The host decodes: WeChat has no TextDecoder.
      fetchText: Effect.fn("Platform.fetchText")(function* (url) {
        const text = (yield* isRemote(url)
          ? request(url, "text")
          : readFile(url, "utf8")) as string;
        // Browsers drop the byte order mark, and JSON.parse rejects it.
        return text.startsWith("\uFEFF") ? text.slice(1) : text;
      }),
      loadWasm: Effect.fn("Platform.loadWasm")(function* (path, imports = {}) {
        if (isOutsidePackage(path)) {
          return yield* new WasmError({
            path,
            detail: `${tag} cannot load ${path}: WASM has to ship inside the game package`,
          });
        }
        const wasm = host.getWebAssembly();
        if (!wasm) {
          return yield* new WasmError({
            path,
            detail: `${tag} cannot load ${path}: this client is too old for WASM`,
          });
        }
        const file = host.wasmFile(localPath(path));
        return yield* Effect.tryPromise({
          try: async () => {
            const result = await wasm.instantiate(file, imports);
            return "instance" in result ? result.instance : result;
          },
          catch: (cause) =>
            new WasmError({
              path,
              detail: `${tag} cannot instantiate ${file}`,
              cause,
            }),
        });
      }),
    };
  });
