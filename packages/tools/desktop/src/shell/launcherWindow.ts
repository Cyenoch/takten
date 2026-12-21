import { timingSafeEqual } from "node:crypto";
import { Cause, Effect, Exit, Option, Queue, Redacted, Result, Scope } from "effect";

import { decodeLauncherRequest, type LauncherRequest } from "../launcherProtocol";
import { LauncherService } from "./launcherService";
import { LAUNCHER_CSP, LAUNCHER_HTML, LAUNCHER_SCRIPT } from "./launcherUi";
import { Native, type Frame } from "./native";
import { ServiceError } from "./service";
import { isValidNormalFrame, UsedPorts } from "./serviceWindow";
import { lockedWindow, trafficLightOffsetForBarHeight } from "./windows";

export const LAUNCHER_WINDOW_TITLE = "Takten — Project Launcher";
export const MAX_LAUNCHER_RPC_BYTES = 64 * 1024;
export const MAX_PENDING_LAUNCHER_RPCS = 32;
export const DEFAULT_LAUNCHER_IDLE_TIMEOUT_SECONDS = 10;
export const DEFAULT_LAUNCHER_BODY_TIMEOUT_MS = 5_000;
const PORT_ATTEMPTS = 10;

export interface LauncherWindowHandle {
  focus(): void;
  requestClose(): void;
  close(): void;
}

interface PendingRpcCall {
  readonly request: LauncherRequest;
  readonly resolve: (response: Response) => void;
}

type BodyReadResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "invalid_header" | "too_large" | "timeout" | "failed" };

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function isSingleCleanHeaderValue(value: string | null): value is string {
  if (value === null || value.length === 0 || value.includes(",")) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function hasMatchingBearerToken(authHeader: string | null, expectedToken: string): boolean {
  if (!isSingleCleanHeaderValue(authHeader)) return false;
  if (!/^Bearer [A-Za-z0-9_-]{16,200}$/.test(authHeader)) return false;
  const supplied = authHeader.slice("Bearer ".length);
  const a = Buffer.from(supplied, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function readBoundedUtf8(
  request: Request,
  maxBytes: number,
  timeoutMs: number,
): Promise<BodyReadResult> {
  const declaredLength = request.headers.get("content-length");
  const transferEncoding = request.headers.get("transfer-encoding");
  if (declaredLength !== null && transferEncoding !== null) {
    return Promise.resolve({ ok: false, reason: "invalid_header" });
  }
  if (transferEncoding !== null) {
    if (
      !isSingleCleanHeaderValue(transferEncoding) ||
      transferEncoding.trim().toLowerCase() !== "chunked"
    ) {
      return Promise.resolve({ ok: false, reason: "invalid_header" });
    }
  }
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength)) {
      return Promise.resolve({ ok: false, reason: "invalid_header" });
    }
    const parsedLen = Number(declaredLength);
    if (!Number.isSafeInteger(parsedLen) || parsedLen < 0) {
      return Promise.resolve({ ok: false, reason: "invalid_header" });
    }
    if (parsedLen > maxBytes) {
      return Promise.resolve({ ok: false, reason: "too_large" });
    }
  }
  if (request.body === null) return Promise.resolve({ ok: true, text: "" });

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;

  return new Promise<BodyReadResult>((resolve) => {
    let settled = false;
    const finish = (result: BodyReadResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        reader.releaseLock();
      } catch {
        // Reader may still be cancelling; ignore lock release race.
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      reader
        .cancel()
        .catch(() => {})
        .finally(() => finish({ ok: false, reason: "timeout" }));
    }, timeoutMs);

    const pump = (): void => {
      reader
        .read()
        .then(({ done, value }) => {
          if (timedOut || settled) return;
          if (done) {
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }
            finish({
              ok: true,
              text: new TextDecoder("utf-8", { fatal: false }).decode(merged),
            });
            return;
          }
          total += value.byteLength;
          if (total > maxBytes) {
            reader
              .cancel()
              .catch(() => {})
              .finally(() => finish({ ok: false, reason: "too_large" }));
            return;
          }
          chunks.push(value);
          pump();
        })
        .catch(() => {
          finish({ ok: false, reason: timedOut ? "timeout" : "failed" });
        });
    };

    pump();
  });
}

/**
 * Opens the sandboxed Launcher window (`lockedWindow`) backed by an ephemeral loopback HTTP + `/rpc`
 * endpoint guarded by `Origin`, `Host`, Bearer token, strict CSP, bounded concurrency/timeouts,
 * and `LauncherRequest` Schema decoding.
 */
export const openLauncherWindow = Effect.fn("openLauncherWindow")(function* (options: {
  readonly frame: Frame;
  readonly idleTimeoutSeconds?: number;
  readonly bodyReadTimeoutMs?: number;
  readonly maxPendingRpcs?: number;
  readonly onOpened?: (handle: LauncherWindowHandle) => void;
  readonly onFocused?: () => void;
  readonly onFrameSave?: (frame: Frame) => void | Effect.Effect<void>;
  readonly setDockProgress?: (progress: number | null) => void;
}) {
  const launcher = yield* LauncherService;
  const native = yield* Native;
  const used = yield* UsedPorts;
  const maxPendingRpcs = Math.max(1, options.maxPendingRpcs ?? MAX_PENDING_LAUNCHER_RPCS);
  const idleTimeoutSeconds = Math.min(
    255,
    Math.max(1, options.idleTimeoutSeconds ?? DEFAULT_LAUNCHER_IDLE_TIMEOUT_SECONDS),
  );
  const bodyReadTimeoutMs = Math.max(
    20,
    options.bodyReadTimeoutMs ?? DEFAULT_LAUNCHER_BODY_TIMEOUT_MS,
  );
  const rpcQueue = yield* Queue.bounded<PendingRpcCall>(maxPendingRpcs);

  const rawSecret = `token-${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
  const token = Redacted.make(rawSecret, { label: "token" });
  let serverActive = true;
  let activeRpcCount = 0;

  const startAllowedLoopbackServer = Effect.fnUntraced(function* () {
    const parent = yield* Effect.scope;
    for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt++) {
      const attemptScope = yield* Scope.fork(parent);
      const started = yield* Effect.acquireRelease(
        Effect.sync(() => {
          let expectedHost = "";
          let expectedOrigin = "";
          const instance = Bun.serve({
            hostname: "localhost",
            port: 0,
            idleTimeout: idleTimeoutSeconds,
            development: false,
            fetch: async (request) => {
              if (!serverActive) {
                return jsonResponse(503, {
                  ok: false,
                  error: { code: "ShuttingDown", message: "Window is closing" },
                });
              }

              let url: URL;
              try {
                url = new URL(request.url);
              } catch {
                return jsonResponse(400, {
                  ok: false,
                  error: { code: "InvalidUrl", message: "Invalid request URL" },
                });
              }

              const hostHeader = request.headers.get("host");
              if (
                !isSingleCleanHeaderValue(hostHeader) ||
                hostHeader !== expectedHost ||
                url.host !== expectedHost
              ) {
                return jsonResponse(403, {
                  ok: false,
                  error: { code: "ForbiddenHost", message: "Non-local host access denied" },
                });
              }

              if (request.method === "GET" && url.pathname === "/") {
                return new Response(LAUNCHER_HTML, {
                  status: 200,
                  headers: {
                    ...SECURITY_HEADERS,
                    "Content-Security-Policy": LAUNCHER_CSP,
                    "Content-Type": "text/html; charset=utf-8",
                  },
                });
              }

              if (request.method === "GET" && url.pathname === "/app.js") {
                return new Response(LAUNCHER_SCRIPT, {
                  status: 200,
                  headers: {
                    ...SECURITY_HEADERS,
                    "Content-Type": "text/javascript; charset=utf-8",
                  },
                });
              }

              if (request.method === "POST" && url.pathname === "/rpc") {
                const originHeader = request.headers.get("origin");
                if (!isSingleCleanHeaderValue(originHeader) || originHeader !== expectedOrigin) {
                  return jsonResponse(403, {
                    ok: false,
                    error: { code: "ForbiddenOrigin", message: "Forbidden request origin" },
                  });
                }
                if (!hasMatchingBearerToken(request.headers.get("authorization"), rawSecret)) {
                  return jsonResponse(401, {
                    ok: false,
                    error: { code: "Unauthorized", message: "Unauthorized request" },
                  });
                }

                if (activeRpcCount >= maxPendingRpcs) {
                  return jsonResponse(429, {
                    ok: false,
                    error: {
                      code: "TooManyRequests",
                      message: "Too many concurrent requests; please try again later",
                    },
                  });
                }

                activeRpcCount++;
                try {
                  const bodyRead = await readBoundedUtf8(
                    request,
                    MAX_LAUNCHER_RPC_BYTES,
                    bodyReadTimeoutMs,
                  );
                  if (!bodyRead.ok) {
                    if (bodyRead.reason === "too_large") {
                      return jsonResponse(413, {
                        ok: false,
                        error: {
                          code: "PayloadTooLarge",
                          message: "Request body exceeds size limit",
                        },
                      });
                    }
                    if (bodyRead.reason === "timeout") {
                      return jsonResponse(408, {
                        ok: false,
                        error: {
                          code: "RequestTimeout",
                          message: "Timed out reading request body",
                        },
                      });
                    }
                    return jsonResponse(400, {
                      ok: false,
                      error: { code: "InvalidRequest", message: "Invalid request headers or body" },
                    });
                  }

                  let parsedJson: unknown;
                  try {
                    parsedJson = JSON.parse(bodyRead.text);
                  } catch {
                    return jsonResponse(400, {
                      ok: false,
                      error: { code: "InvalidJson", message: "Invalid JSON request body" },
                    });
                  }

                  const decoded = decodeLauncherRequest(parsedJson);
                  if (Result.isFailure(decoded)) {
                    return jsonResponse(400, {
                      ok: false,
                      error: {
                        code: "InvalidRequest",
                        message: "Unsupported or invalid request action",
                      },
                    });
                  }

                  const rpcResponse = await new Promise<Response>((resolve) => {
                    if (!serverActive) {
                      resolve(
                        jsonResponse(503, {
                          ok: false,
                          error: { code: "ShuttingDown", message: "Window is closing" },
                        }),
                      );
                      return;
                    }
                    const offered = Queue.offerUnsafe(rpcQueue, {
                      request: decoded.success,
                      resolve,
                    });
                    if (!offered) {
                      resolve(
                        jsonResponse(429, {
                          ok: false,
                          error: {
                            code: "TooManyRequests",
                            message: "Too many concurrent requests; please try again later",
                          },
                        }),
                      );
                    }
                  });
                  return rpcResponse;
                } finally {
                  activeRpcCount--;
                }
              }

              return jsonResponse(404, {
                ok: false,
                error: { code: "NotFound", message: "Route not found" },
              });
            },
          });
          expectedHost = `localhost:${instance.port}`;
          expectedOrigin = `http://${expectedHost}`;
          return { instance, origin: expectedOrigin, port: String(instance.port) };
        }),
        ({ instance }) => Effect.promise(() => instance.stop(true)).pipe(Effect.ignore),
      ).pipe(Scope.provide(attemptScope));

      if (!used.has(started.port)) {
        used.set(started.port, `launcher\0${rawSecret}`);
        return started;
      }
      yield* Scope.close(attemptScope, Exit.void);
    }

    return yield* new ServiceError({
      problem: `launcher server received an already-used port ${PORT_ATTEMPTS} times in a row`,
    });
  });

  const finalFrame = yield* Effect.scoped(
    Effect.gen(function* () {
      const server = yield* startAllowedLoopbackServer();

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          serverActive = false;
          const remaining = yield* Queue.clear(rpcQueue);
          for (const item of remaining) {
            item.resolve(
              jsonResponse(503, {
                ok: false,
                error: { code: "ShuttingDown", message: "Window closed" },
              }),
            );
          }
        }),
      );

      type MountedLauncherWindow = Effect.Success<ReturnType<typeof lockedWindow>>;
      let mountedWindow: MountedLauncherWindow | null = null;

      const pushOpenState = (
        payload:
          | { readonly status: "opening"; readonly path: string }
          | { readonly status: "idle"; readonly path?: string }
          | { readonly status: "error"; readonly path?: string; readonly message: string },
      ) => {
        const serialized = JSON.stringify(payload);
        mountedWindow?.runOriginScript(
          `globalThis.__taktenLauncherOpenState = ${serialized};
if (typeof globalThis.CustomEvent === "function" && typeof globalThis.dispatchEvent === "function") {
  globalThis.dispatchEvent(new globalThis.CustomEvent("takten:launcher-open-state", { detail: globalThis.__taktenLauncherOpenState }));
}`,
        );
      };

      const applyDockProgress = (value: number | null) => {
        (options.setDockProgress ?? native.setDockProgress)(value);
      };

      let activeDockOpenings = 0;
      const beginOpenFeedback = (path?: string) => {
        activeDockOpenings++;
        applyDockProgress(0.35);
        if (path !== undefined) {
          pushOpenState({ status: "opening", path });
        }
      };
      const endOpenFeedback = (
        outcome:
          | { readonly ok: true; readonly path?: string }
          | { readonly ok: false; readonly path?: string; readonly message: string },
      ) => {
        activeDockOpenings = Math.max(0, activeDockOpenings - 1);
        if (activeDockOpenings === 0) {
          applyDockProgress(null);
        }
        if (outcome.ok) {
          pushOpenState({
            status: "idle",
            ...(outcome.path !== undefined && { path: outcome.path }),
          });
        } else {
          pushOpenState({
            status: "error",
            ...(outcome.path !== undefined && { path: outcome.path }),
            message: outcome.message,
          });
        }
      };

      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            const pending = yield* Queue.take(rpcQueue);
            let answered = false;
            const replyOnce = (response: Response) => {
              if (answered) return;
              answered = true;
              pending.resolve(response);
            };
            const trackedOpenPath =
              pending.request._tag === "OpenProject" ? pending.request.canonicalDir : undefined;
            const tracksOpenLifecycle =
              pending.request._tag === "OpenProject" ||
              (pending.request._tag === "CreateProject" &&
                pending.request.openAfterCreate !== false);
            if (tracksOpenLifecycle) {
              beginOpenFeedback(trackedOpenPath);
            }
            let settledOpenFeedback = false;
            yield* Effect.gen(function* () {
              const exit = yield* Effect.exit(launcher.handleWebviewRequest(pending.request));
              if (Exit.isSuccess(exit)) {
                if (tracksOpenLifecycle) {
                  settledOpenFeedback = true;
                  const createdPath =
                    pending.request._tag === "CreateProject" &&
                    exit.value &&
                    typeof exit.value === "object" &&
                    "createdDir" in exit.value &&
                    typeof exit.value.createdDir === "string"
                      ? exit.value.createdDir
                      : trackedOpenPath;
                  endOpenFeedback({
                    ok: true,
                    ...(createdPath !== undefined && { path: createdPath }),
                  });
                }
                replyOnce(jsonResponse(200, { ok: true, data: exit.value }));
              } else {
                const typedErr = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
                const errorMessage = typedErr?.message ?? "Operation failed";
                if (tracksOpenLifecycle) {
                  settledOpenFeedback = true;
                  endOpenFeedback({
                    ok: false,
                    ...(trackedOpenPath !== undefined && { path: trackedOpenPath }),
                    message: errorMessage,
                  });
                }
                replyOnce(
                  jsonResponse(typedErr !== undefined ? 422 : 500, {
                    ok: false,
                    error: {
                      code: typedErr?.code ?? "InternalError",
                      message: errorMessage,
                      ...(typedErr?.publishedPath !== undefined && {
                        publishedPath: typedErr.publishedPath,
                      }),
                      ...(typedErr?.preservedOnDisk !== undefined && {
                        preservedOnDisk: typedErr.preservedOnDisk,
                      }),
                      ...(typedErr?.underlyingProblem !== undefined && {
                        underlyingProblem: typedErr.underlyingProblem,
                      }),
                    },
                  }),
                );
              }
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (tracksOpenLifecycle && !settledOpenFeedback) {
                    endOpenFeedback({
                      ok: false,
                      ...(trackedOpenPath !== undefined && { path: trackedOpenPath }),
                      message: "Project open cancelled",
                    });
                  }
                  replyOnce(
                    jsonResponse(503, {
                      ok: false,
                      error: { code: "ShuttingDown", message: "Window closed" },
                    }),
                  );
                }),
              ),
            );
          }),
        ),
      );

      const launcherTrafficLightOffset = trafficLightOffsetForBarHeight(44);
      const mounted = yield* lockedWindow({
        title: LAUNCHER_WINDOW_TITLE,
        frame: options.frame,
        session: { origin: server.origin, token },
        titleBarStyle: native.platform === "linux" ? "default" : "hiddenInset",
        trafficLightOffset: launcherTrafficLightOffset,
        enableLauncherShortcut: false,
      });
      mountedWindow = mounted;

      let lastNormalFrame: Frame = options.frame;
      const refreshNormalFrame = () => {
        if (!mounted.isFullScreen() && !mounted.isMaximized()) {
          const nextFrame = mounted.frame();
          if (isValidNormalFrame(nextFrame)) {
            lastNormalFrame = nextFrame;
          }
        }
      };
      refreshNormalFrame();

      const syncTrafficLightPosition = () => {
        refreshNormalFrame();
        if (!mounted.isFullScreen()) {
          mounted.setWindowButtonPosition(
            launcherTrafficLightOffset.x,
            launcherTrafficLightOffset.y,
          );
        }
      };

      const removeResize = mounted.onResize(syncTrafficLightPosition);
      const removeWillClose = mounted.onWillClose(() => {
        refreshNormalFrame();
        return true;
      });
      const removeFocused = mounted.onFocused(() => {
        options.onFocused?.();
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          removeWillClose();
          removeFocused();
          removeResize();
          if (activeDockOpenings > 0) {
            activeDockOpenings = 0;
            applyDockProgress(null);
          }
        }),
      );

      options.onOpened?.({
        focus: () => mounted.focus(),
        requestClose: () => mounted.requestClose(),
        close: () => {
          refreshNormalFrame();
          mounted.close();
        },
      });

      yield* mounted.closed;
      return lastNormalFrame;
    }),
  );

  const saved = options.onFrameSave?.(finalFrame);
  if (Effect.isEffect(saved)) yield* saved;
});
