import type { EntityId } from "@takten/ecs";
import { AssetLoadError, Assets, NoLoaderError } from "@takten/assets";
import { captureSimulationAssets, type RunContent } from "@takten/build/content";
import { checkReproSetup, createReproServices } from "@takten/build/reproduction";
import {
  createGameApp,
  drawFirstFrame,
  withLaunch,
  type CodeSubpackageLoaders,
} from "@takten/build/runtime";
import { CurrentApp, FRAME_ORDER, SandboxRegistry, type App, type Plugin } from "@takten/core";
import { logPlugin } from "@takten/log";
import type { Vec2 } from "@takten/math";
import { Navigation3D } from "@takten/navigation/spatial";
import {
  createFetchHttpSend,
  createSandboxClipboard,
  createSandboxFileStore,
  createSandboxStorage,
  Platform,
  PlatformError,
  type PlatformApi,
  type PlatformHttpRequest,
  type PlatformHttpResponse,
  wrapPlatformWithSandbox,
} from "@takten/platform";
import { Render, viewAt } from "@takten/render";
import { PixiRender } from "@takten/render-pixi";
import { Physics3D } from "@takten/physics3d";
import type { PhysicsInspector } from "./physicsInspector";
import {
  currentScene,
  documentKind,
  Library,
  resolveSceneLaunch,
  type SceneLaunch,
  type SceneTarget,
  DocumentError,
  resolveDocument,
  type ResolvedDocument,
  type SceneData,
} from "@takten/scene";
import { sceneAssets } from "@takten/scene/runtime";
import { CommandError, dataEqual, type DataRoot } from "@takten/commands";
import { RequestError, type ClientState } from "@takten/session/client";
import { createUiDebug, type UiDebugController } from "@takten/ui/debug";
import { Cause, Effect, Exit, Layer, Option, Scope } from "effect";

import {
  createUiPickStore,
  uiPickOverlayPlugin,
  type UiPickState,
} from "../../plugins/uiInspector/overlay";

import type { SandboxControlResult } from "../../sandboxServer";
import { stepOf, type ConsoleLog } from "../console/log";
import { ActionTrial, trialInputs, type TrialSelection } from "./actionTrial";
import { playInput, type PlaySelection } from "./playInput";
import { freezeRunDataSnapshot, type RunDataSnapshot } from "../contentSnapshot";
import type { EditorService } from "../editor";
import { t } from "../messages";
import { createPlatform, type EditorPlatformOptions } from "../platform";
import { collisionOptions, prepareProjectDocuments } from "../projectDocuments";
import { openScopedEditor, runEditorPromise } from "../runtime";
import { Store } from "../store";
import { PlayRuntimeError, UserError } from "../userError";
import { canvasColor } from "../viewport/colors";
import { AppDataFiles } from "../viewport/dataFiles";
import { assetResolver } from "../viewport/editView";
import { EntityShapes } from "../viewport/entityShapes";
import { CLICK_RANGE, selectAt } from "../viewport/select";
import { SpatialSelection } from "../viewport/spatialPick";
import type { ShownWorld } from "../viewport/types";
import { drawGhostTrajectory, type GhostTrajectorySnapshot } from "./ghostTrajectory";
import {
  drawPhysicsOverlaps,
  type MtvPushOutResult,
  type PausedOverlapReport,
} from "./physicsOverlap";
import { editorDebugPlugin } from "./debug";
import type { EditScopeMode, PlayEdits } from "./edits";
import { runHashes } from "./hashes";
import {
  createLiveDevGuard,
  defaultRunEnvState,
  type EditorRunEnvState,
  type HttpWriteMethod,
  type LiveDevGuard,
  type NetworkCallRecord,
} from "./liveDevGuard";
import { FakeServicesControl, fakeServices, savesPlugin } from "./sandboxDeps";
import {
  createSandboxDbBridge,
  type NetworkEndpointRule,
  type PlatformContractId,
  type ServiceOutcomePreset,
} from "./sandboxDevtools";
import type {
  NetworkSliderConditions,
  RemoteRoomReplayController,
  TwoPlayerRollbackSandbox,
} from "./multiplayerSandbox";
import { decodeTaktenReproRecording, type TaktenRepro } from "./reproExport";
import { PlaySession, type PlayState, type PrepareSeekHook, type SandboxHandles } from "./session";
import { refreshPlayScene } from "./scenePresentation";
import { Timeline, type StepFault } from "./timeline";

export {
  transitionPlayLifecycle,
  type PlayLifecycleEvent,
  type PlayRunLifecycle,
  type PlayState,
  type PrepareSeekHook,
  type SandboxHandles,
  type SeekPreparationContext,
} from "./session";

type Content = Pick<ClientState, "documents" | "data">;

interface PreparedImport {
  readonly mount: HTMLElement;
  readonly publishDocuments: () => void;
  readonly services: ReturnType<typeof createReproServices>;
}

/** Supported playback speed multipliers for Editor Play mode. */
export const PLAY_SPEEDS = [0.25, 0.5, 1, 2] as const;
export type PlaySpeed = (typeof PLAY_SPEEDS)[number];

/** Scales a raw frame delta (clamped to 0.25s) by the active Play speed multiplier. */
export function scalePlayFrameDt(rawDtSeconds: number, speed: PlaySpeed): number {
  const clamped = Math.min(0.25, Math.max(0, rawDtSeconds));
  return clamped * speed;
}

const nowMs = (): number =>
  (globalThis as { readonly performance?: { now(): number } }).performance?.now() ?? Date.now();

const ASSET_ERROR_PREFIX_RE = /^(?:\[scene\]\s+\S+\s+cannot be prepared:\s*)?\[assets\]\s/;

function toPlayRuntimeError(error: unknown): unknown {
  if (
    error instanceof UserError ||
    error instanceof PlayRuntimeError ||
    error instanceof DocumentError ||
    error instanceof AssetLoadError ||
    error instanceof NoLoaderError ||
    error instanceof RequestError ||
    error instanceof CommandError ||
    (error instanceof Error && ASSET_ERROR_PREFIX_RE.test(error.message))
  ) {
    return error;
  }
  return new PlayRuntimeError(error);
}

const EDITOR_HTTP_PREFIXES = [
  "/_editor/",
  "/_sandbox/",
  "/api/content/",
  "/api/services/",
  "/api/repair/",
  "/assets/",
  "/code/",
  "/@",
  "/src/",
  "/node_modules/",
] as const;

function parseRequestTarget(url: string): {
  readonly pathname: string;
  readonly isLocalOrRelative: boolean;
} {
  if (url.startsWith("/")) {
    return { pathname: url.split(/[?#]/, 1)[0] ?? url, isLocalOrRelative: true };
  }
  try {
    const loc = (globalThis as { readonly location?: { readonly origin?: string } }).location;
    const base = loc?.origin && /^https?:\/\//.test(loc.origin) ? loc.origin : "http://localhost";
    const parsed = new URL(url, base);
    const sameOrigin =
      (loc?.origin ? parsed.origin === loc.origin : false) ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1";
    return { pathname: parsed.pathname, isLocalOrRelative: sameOrigin };
  } catch {
    return { pathname: url, isLocalOrRelative: false };
  }
}

function isEditorInternalHttpPath(pathname: string): boolean {
  return EDITOR_HTTP_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function parseJsonOrStringPayload(raw: string | ArrayBuffer | undefined): unknown {
  if (raw === undefined) return null;
  if (typeof raw !== "string") return `[binary:${raw.byteLength}]`;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return raw;
    }
  }
  return raw.length > 0 ? raw : null;
}

function matchNetworkRule(
  rules: readonly NetworkEndpointRule[],
  method: string,
  pathname: string,
  url: string,
): NetworkEndpointRule | undefined {
  const candidates = [`${method} ${pathname}`, pathname, `${method} ${url}`, url];
  return rules.find((r) => candidates.includes(r.tag));
}

export interface InterceptedHttpRequest {
  readonly url: string;
  readonly method?: string;
  readonly data?: string;
}

function normalizeHttpMethod(rawMethod?: string): HttpWriteMethod {
  const upper = (rawMethod ?? "GET").toUpperCase();
  if (upper === "POST" || upper === "PUT" || upper === "PATCH" || upper === "DELETE") {
    return upper;
  }
  return "GET";
}

/**
 * Intercepts game HTTP / `fetch` traffic in `Sandbox` mode (such as `/api/auth/guest` and `/api/telemetry`)
 * so `Virtual RPC & Network` logs and applies endpoint mock rules instead of hitting Editor localhost with 404s.
 */
export function createSandboxHttpInterceptor(options: {
  readonly getRunEnv: () => EditorRunEnvState;
  readonly getRules: () => readonly NetworkEndpointRule[];
  readonly recordCall: (
    entry: Omit<NetworkCallRecord, "seq" | "stepIndex" | "timelineEpoch">,
  ) => void;
}) {
  const evaluate = (request: InterceptedHttpRequest) => {
    const env = options.getRunEnv();
    if (env.mode !== "sandbox") return null;
    const { pathname, isLocalOrRelative } = parseRequestTarget(request.url);
    if (isEditorInternalHttpPath(pathname)) return null;
    const method = normalizeHttpMethod(request.method);
    const rule = matchNetworkRule(options.getRules(), method, pathname, request.url);
    if (rule) {
      if (rule.mode === "passthrough") return null;
      return { kind: "rule" as const, rule, method, pathname };
    }
    const isGameApi = isLocalOrRelative && pathname.startsWith("/api/");
    if (!isGameApi && env.rpcBackend !== "schema-mock") return null;
    if (!isGameApi && !pathname.startsWith("/api/") && !pathname.startsWith("/rpc")) return null;
    return { kind: "schema-mock" as const, method, pathname };
  };

  const delayMsFor = (match: NonNullable<ReturnType<typeof evaluate>>): number => {
    if (match.kind !== "rule") return 0;
    const d = match.rule.delayMs;
    return d !== undefined && Number.isFinite(d) && d > 0 ? d : 0;
  };

  const resolveMatchedResponse = (
    request: InterceptedHttpRequest,
    match: NonNullable<ReturnType<typeof evaluate>>,
    delayMs: number,
  ): PlatformHttpResponse => {
    const payload = parseJsonOrStringPayload(request.data);
    const tag = `${match.method} ${match.pathname}`;
    if (match.kind === "rule") {
      const { rule } = match;
      if (rule.mode === "error") {
        const errorTag = rule.errorTag?.trim() || "InjectedHttpError";
        const errorMessage = rule.errorMessage?.trim() || `Injected ${errorTag} for ${tag}`;
        options.recordCall({
          channel: "HttpApi",
          tag,
          method: match.method,
          payload,
          ok: false,
          dryRun: true,
          durationMs: delayMs,
          errorTag,
          errorMessage,
        });
        throw new PlatformError({ detail: errorMessage });
      }
      let parsed: unknown = {};
      if (rule.valueJson !== undefined && rule.valueJson.trim().length > 0) {
        try {
          parsed = JSON.parse(rule.valueJson);
        } catch {
          parsed = rule.valueJson;
        }
      }
      options.recordCall({
        channel: "HttpApi",
        tag,
        method: match.method,
        payload,
        response: parsed,
        ok: true,
        dryRun: true,
        durationMs: delayMs,
      });
      return {
        statusCode: 200,
        header: { "content-type": "application/json" },
        data: typeof parsed === "string" ? parsed : JSON.stringify(parsed ?? {}),
      };
    }

    const responseBody = {};
    options.recordCall({
      channel: "HttpApi",
      tag,
      method: match.method,
      payload,
      response: responseBody,
      ok: true,
      dryRun: true,
      durationMs: 0,
    });
    return {
      statusCode: 200,
      header: { "content-type": "application/json" },
      data: "{}",
    };
  };

  return {
    tryHttpSend(
      request: PlatformHttpRequest,
    ): Effect.Effect<PlatformHttpResponse, PlatformError> | null {
      const match = evaluate(request);
      if (!match) return null;
      return Effect.gen(function* () {
        const delayMs = delayMsFor(match);
        if (delayMs > 0) yield* Effect.sleep(delayMs);
        return yield* Effect.try({
          try: () => resolveMatchedResponse(request, match, delayMs),
          catch: (e) => (e instanceof PlatformError ? e : new PlatformError({ detail: String(e) })),
        });
      });
    },
    shouldInterceptUrl(url: string, method = "GET"): boolean {
      return evaluate({ url, method: method.toUpperCase() }) !== null;
    },
    async executeForFetch(request: InterceptedHttpRequest): Promise<Response | null> {
      const match = evaluate(request);
      if (!match) return null;
      const delayMs = delayMsFor(match);
      if (delayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
      const res = resolveMatchedResponse(request, match, delayMs);
      return new Response(typeof res.data === "string" ? res.data : new Uint8Array(res.data), {
        status: res.statusCode,
        headers: res.header,
      });
    },
  };
}

interface SandboxFetchEntry {
  readonly id: number;
  readonly interceptor: ReturnType<typeof createSandboxHttpInterceptor>;
  readonly replay?: PlatformApi["httpSend"] | undefined;
}

interface SandboxFetchDispatcher {
  readonly origFetch: typeof globalThis.fetch;
  readonly wrapper: typeof globalThis.fetch;
  readonly stack: SandboxFetchEntry[];
}

const activeFetchDispatchers = new WeakMap<
  { fetch: typeof globalThis.fetch },
  SandboxFetchDispatcher
>();
let nextFetchGuardId = 1;

function createPlayHttpSend(
  sandbox: ReturnType<typeof createSandboxHttpInterceptor>,
  guard: LiveDevGuard,
): PlatformApi["httpSend"] {
  // Page fetch follows the newest sandbox. A game's Platform must keep its own
  // transport even when an incoming replay is active during asynchronous cleanup.
  const hostFetch = activeFetchDispatchers.get(globalThis)?.origFetch ?? globalThis.fetch;
  const send = guard.guardHttpSend(
    createFetchHttpSend("[platform/web]", hostFetch.bind(globalThis)),
  );
  return (request) => {
    const mock = sandbox.tryHttpSend(request);
    if (mock) return mock;
    // Capture the original write restriction, then check this run's sandbox on every execution.
    const guarded = send(request);
    return Effect.suspend(() => sandbox.tryHttpSend(request) ?? guarded);
  };
}

/**
 * Guards `target.fetch` in `Sandbox` mode using a single per-target delegating dispatcher so
 * overlapping or out-of-order `PlayRun` disposals can never clobber an active run's interceptor or
 * permanently leak a disposed wrapper onto `target.fetch`. Invokes bypassed calls via
 * `origFetch.call(target, ...)` so WebIDL hosts (`window.fetch`) never throw `Illegal invocation`.
 */
export function installSandboxFetchGuard(
  sandboxHttp: ReturnType<typeof createSandboxHttpInterceptor>,
  target: { fetch: typeof globalThis.fetch } = globalThis,
  replay?: PlatformApi["httpSend"],
): () => void {
  let dispatcher = activeFetchDispatchers.get(target);
  if (!dispatcher) {
    const origFetch = target.fetch;
    const stack: SandboxFetchEntry[] = [];
    const wrapper = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const entry = stack.at(-1);
      const current = entry?.interceptor;
      if (current) {
        const reqUrl =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (
          init?.method ?? (input instanceof Request ? input.method : "GET")
        ).toUpperCase();
        if (entry.replay) {
          const base = globalThis.location?.origin ?? "http://localhost";
          const url = new URL(reqUrl, base);
          if (
            url.protocol === "data:" ||
            url.protocol === "blob:" ||
            (url.origin === base && isEditorInternalHttpPath(url.pathname))
          ) {
            return origFetch.call(target, input, init);
          }
          if (method !== "GET" && method !== "POST" && method !== "DELETE" && method !== "PUT") {
            throw new Error(`[repro] no recorded response for ${method} ${url.pathname}`);
          }
          const result = await runEditorPromise(entry.replay({ method, url: reqUrl }));
          return new Response(result.data, { status: result.statusCode, headers: result.header });
        }
        if (current.shouldInterceptUrl(reqUrl, method)) {
          let bodyData: string | undefined;
          if (typeof init?.body === "string") bodyData = init.body;
          else if (init?.body instanceof URLSearchParams) bodyData = init.body.toString();
          else if (init?.body !== undefined && typeof init.body !== "object")
            bodyData = String(init.body);
          else if (input instanceof Request) {
            bodyData = await input
              .clone()
              .text()
              .catch(() => undefined);
          }
          const platformReq: InterceptedHttpRequest =
            method === "POST" || method === "PUT" || method === "PATCH"
              ? {
                  url: reqUrl,
                  method,
                  ...(bodyData !== undefined ? { data: bodyData } : {}),
                }
              : { url: reqUrl, method: method === "DELETE" ? "DELETE" : "GET" };
          const mocked = await current.executeForFetch(platformReq);
          if (mocked) return mocked;
        }
      }
      return origFetch.call(target, input, init);
    }) as typeof globalThis.fetch;
    dispatcher = { origFetch, wrapper, stack };
    activeFetchDispatchers.set(target, dispatcher);
    target.fetch = wrapper;
  }

  const id = nextFetchGuardId++;
  dispatcher.stack.push({ id, interceptor: sandboxHttp, replay });
  let restored = false;

  return () => {
    if (restored) return;
    restored = true;
    const currentDispatcher = activeFetchDispatchers.get(target);
    if (!currentDispatcher) return;
    const index = currentDispatcher.stack.findIndex((entry) => entry.id === id);
    if (index !== -1) {
      currentDispatcher.stack.splice(index, 1);
    }
    if (currentDispatcher.stack.length === 0) {
      activeFetchDispatchers.delete(target);
      if (target.fetch === currentDispatcher.wrapper) {
        target.fetch = currentDispatcher.origFetch;
      }
    }
  };
}

function normalizeAssetPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function resolveRelativeJsonAsset(baseFile: string, ref: string): string {
  const cleanRef = normalizeAssetPath(ref);
  if (!ref.startsWith("./") && !ref.startsWith("../")) return cleanRef;
  const baseDir = normalizeAssetPath(baseFile).split("/").slice(0, -1);
  for (const segment of normalizeAssetPath(ref).split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (baseDir.length > 0) baseDir.pop();
    } else {
      baseDir.push(segment);
    }
  }
  return baseDir.join("/");
}

function extractAssetStrings(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractAssetStrings(item, out);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) extractAssetStrings(v, out);
  }
}

/**
 * Computes all subpackages referenced directly or via nested scenes by `sceneFile` so `Play Current Scene`
 * can preload them before `enterScene` instead of failing on unloaded subpackage assets.
 */
export function collectRequiredSubpackagesForScene(
  sceneFile: string,
  allDocs: Readonly<Record<string, SceneData>>,
  snapshot: Pick<RunDataSnapshot, "assetSubpackages" | "sceneSubpackages" | "subpackages">,
): { readonly subpackages: readonly string[]; readonly jsonAssets: readonly string[] } {
  const pkgs = new Set<string>();
  const jsonAssets = new Set<string>();
  const visitedScenes = new Set<string>();
  const queue = [sceneFile];

  while (queue.length > 0) {
    const file = normalizeAssetPath(queue.pop()!);
    if (visitedScenes.has(file)) continue;
    visitedScenes.add(file);
    const scenePkg = Object.hasOwn(snapshot.sceneSubpackages, file)
      ? snapshot.sceneSubpackages[file]
      : undefined;
    if (scenePkg !== undefined) pkgs.add(scenePkg);
    const doc = allDocs[file];
    if (!doc) continue;
    for (const { asset, path } of sceneAssets([doc])) {
      const normalized = normalizeAssetPath(path);
      if (asset === "scene") {
        if (Object.hasOwn(allDocs, path)) queue.push(path);
        else if (Object.hasOwn(allDocs, normalized)) queue.push(normalized);
      }
      const pkg =
        (Object.hasOwn(snapshot.assetSubpackages, path)
          ? snapshot.assetSubpackages[path]
          : undefined) ??
        (Object.hasOwn(snapshot.assetSubpackages, normalized)
          ? snapshot.assetSubpackages[normalized]
          : undefined) ??
        (Object.hasOwn(snapshot.subpackages, path) ? snapshot.subpackages[path] : undefined) ??
        (Object.hasOwn(snapshot.subpackages, normalized)
          ? snapshot.subpackages[normalized]
          : undefined) ??
        (Object.hasOwn(snapshot.sceneSubpackages, path)
          ? snapshot.sceneSubpackages[path]
          : undefined) ??
        (Object.hasOwn(snapshot.sceneSubpackages, normalized)
          ? snapshot.sceneSubpackages[normalized]
          : undefined);
      if (pkg !== undefined) pkgs.add(pkg);
      if (normalized.endsWith(".json")) jsonAssets.add(normalized);
    }
  }

  return { subpackages: [...pkgs], jsonAssets: [...jsonAssets] };
}

export interface PlaySubpackageWiring {
  readonly platformOptions: Pick<
    EditorPlatformOptions,
    "subpackages" | "dataFiles" | "codeLoaders" | "codeSubpackages"
  >;
  readonly playDocuments: Readonly<Record<string, SceneData>>;
  readonly scenesInSubpackages?: Readonly<Record<string, string>>;
}

/**
 * Builds isolated `PlayRun` platform options and deferred scene maps from a frozen snapshot
 * so `PlayRun` enforces code, asset, and scene subpackages without affecting `EditView`.
 */
export function buildPlaySubpackageWiring(
  snapshot: Pick<
    RunDataSnapshot,
    "subpackages" | "dataFiles" | "assetSubpackages" | "sceneSubpackages"
  >,
  allDocuments: Readonly<Record<string, SceneData>>,
  codeLoaders?: CodeSubpackageLoaders,
): PlaySubpackageWiring {
  const sceneSubpackages = snapshot.sceneSubpackages;
  const hasSceneSubpackages = Object.keys(sceneSubpackages).length > 0;
  const sceneDataFiles: Record<string, string> = {};
  const sceneSubpackageEntries: Record<string, string> = {};
  for (const [sceneFile, pkg] of Object.entries(sceneSubpackages)) {
    const dataPath = `@scene/${sceneFile}`;
    sceneSubpackageEntries[dataPath] = pkg;
    if (Object.hasOwn(allDocuments, sceneFile)) {
      sceneDataFiles[dataPath] = JSON.stringify(allDocuments[sceneFile]);
    }
  }
  const subpackages: Record<string, string> = {
    ...snapshot.subpackages,
    ...snapshot.assetSubpackages,
    ...sceneSubpackageEntries,
  };
  const dataFiles: Record<string, string> = {
    ...snapshot.dataFiles,
    ...sceneDataFiles,
  };
  const codeSubpackages = codeLoaders ? Object.keys(codeLoaders) : undefined;
  const playDocuments = hasSceneSubpackages
    ? Object.fromEntries(
        Object.entries(allDocuments).filter(
          ([docFile]) => !Object.hasOwn(sceneSubpackages, docFile),
        ),
      )
    : allDocuments;
  return {
    platformOptions: {
      subpackages,
      dataFiles,
      ...(codeLoaders ? { codeLoaders, codeSubpackages } : {}),
    },
    playDocuments,
    ...(hasSceneSubpackages ? { scenesInSubpackages: sceneSubpackages } : {}),
  };
}

/**
 * Keeps any deferred subpackage scenes whose subpackages were already preloaded (e.g. during
 * `Play Current Scene`) inside `playDocuments` and out of `scenesInSubpackages` so `withSceneData`
 * never skips nested subpackage scenes loaded before `createGameApp`.
 */
export function withPreloadedSubpackages(
  wiring: PlaySubpackageWiring,
  allDocuments: Readonly<Record<string, SceneData>>,
  preloadedSubpackages: ReadonlySet<string>,
): PlaySubpackageWiring {
  if (preloadedSubpackages.size === 0 || !wiring.scenesInSubpackages) return wiring;
  const playDocuments: Record<string, SceneData> = { ...wiring.playDocuments };
  const remainingScenes: Record<string, string> = {};
  for (const [sceneFile, pkg] of Object.entries(wiring.scenesInSubpackages)) {
    if (preloadedSubpackages.has(pkg)) {
      if (Object.hasOwn(allDocuments, sceneFile)) {
        playDocuments[sceneFile] = allDocuments[sceneFile]!;
      }
    } else {
      remainingScenes[sceneFile] = pkg;
    }
  }
  return {
    platformOptions: wiring.platformOptions,
    playDocuments,
    ...(Object.keys(remainingScenes).length > 0 ? { scenesInSubpackages: remainingScenes } : {}),
  };
}

/**
 * Wraps `platform.loadSubpackage` and returns the Play `editor.files` plugin so compiled data files
 * (such as `.skinset.json` in unloaded subpackages) defer until their subpackage loads, while loaded
 * or root data files apply immediately at startup without triggering premature asset load failures.
 */
export function createPlaySubpackageDataFiles(
  editor: EditorService,
  basePlatform: PlatformApi,
  assetSubpackages: Readonly<Record<string, string>>,
  input?: Pick<ClientState, "data" | "status"> & {
    readonly animations?: Readonly<Record<string, string>>;
  },
  simulation?: RunContent["simulation"],
): { readonly platform: PlatformApi; readonly plugin: Plugin } {
  const loadedSubpackages = new Set<string>();
  let dataFilesSync: AppDataFiles | null = null;
  const platform: PlatformApi = Object.assign(Object.create(basePlatform) as PlatformApi, {
    loadSubpackage: (name: string, onProgress?: Parameters<PlatformApi["loadSubpackage"]>[1]) =>
      basePlatform.loadSubpackage(name, onProgress).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            loadedSubpackages.add(name);
            dataFilesSync?.syncSubpackage(name);
          }),
        ),
      ),
  });
  const plugin: Plugin = {
    name: "editor.files",
    build: (b) => {
      b.startup((started) => {
        dataFilesSync = new AppDataFiles(editor, started, false, {
          ...(input?.animations && { animations: input.animations }),
          subpackageOf: (assetPath) =>
            Object.hasOwn(assetSubpackages, assetPath) ? assetSubpackages[assetPath] : undefined,
          isSubpackageLoaded: (pkg) => loadedSubpackages.has(pkg),
        });
        dataFilesSync.sync(input);
      });
      if (input && simulation?.files.length) {
        // Keep the captured simulation even for deferred assets. Only compatible edits reach the renderer.
        let published = input.data;
        let inspected = editor.connection.state.data;
        b.presentationFrame(
          "editor.files",
          () => () => {
            const { data, status } = editor.connection.state;
            if (inspected === data) return;
            let next: Map<string, DataRoot> | undefined;
            for (const { file, content, runtimeContent } of simulation.files) {
              const value = data.get(file);
              if (!value || value === inspected.get(file) || value === published.get(file))
                continue;
              if (dataEqual(content, runtimeContent(value))) {
                next ??= new Map(published);
                next.set(file, value);
              }
            }
            inspected = data;
            if (next) {
              published = next;
              dataFilesSync?.sync({ data: next, status });
            }
          },
          FRAME_ORDER.input,
        );
      }
      b.layer(
        Layer.effectDiscard(
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              dataFilesSync = null;
            }),
          ),
        ),
      );
    },
  };
  return { platform, plugin };
}

/** Browser Editor Play wrapper: binds `PlaySession` to the Viewport rAF loop and selection gizmos. */
export class PlayRun {
  get trial() {
    return this.timeline.trial;
  }
  physicsInspector?: PhysicsInspector;
  navigationInspector?: Store<{
    enabled: boolean;
    nav: Navigation3D["Service"];
    render: PixiRender;
  }>;
  readonly speedState = new Store<{ readonly speed: PlaySpeed }>({ speed: 1 });
  readonly uiDebug: UiDebugController;
  readonly uiPick: Store<UiPickState>;
  private readonly session: PlaySession;
  private readonly scope: Scope.Closeable;
  private disposedPromise: Promise<void> | null = null;
  private readonly shapes: EntityShapes;
  private readonly spatialSelection: SpatialSelection;
  private entities: ReadonlyMap<string, EntityId> = new Map();
  private lastClick: Vec2 | null = null;
  private lastTickMs = nowMs();
  private frameRequest = 0;
  private readonly scenes = new Map<string, ResolvedDocument>();
  private inspectedDocuments?: Content["documents"];
  private restartRequired?: Error;
  private pending: { repro?: PreparedImport } | undefined;
  private view?: EditorService["running"]["state"];

  private constructor(
    private readonly editor: EditorService,
    readonly app: App,
    scope: Scope.Closeable,
    timeline: Timeline,
    private readonly log: ConsoleLog,
    private readonly publishedEdits: PlayEdits,
    readonly launch: SceneLaunch,
    readonly revision: string,
    readonly from: string | null,
    private readonly content: Content & {
      readonly registry: EditorService["registry"];
      readonly simulation?: RunContent["simulation"];
    },
    readonly snapshot: RunDataSnapshot,
    sandbox: SandboxHandles,
    onReconnectLive?: () => void,
    onRestartLive?: () => void,
    onReplayNetworkCall?: (record: NetworkCallRecord) => Promise<void> | void,
    hasProjectServer?: boolean,
    initialRunEnv?: EditorRunEnvState,
    uiDebug?: UiDebugController,
    uiPick?: Store<UiPickState>,
    prepared?: PreparedImport,
  ) {
    this.pending = prepared ? { repro: prepared } : {};
    // A disk capture may already differ from the open draft. Watch only subsequent edits.
    this.inspectedDocuments = content.simulation
      ? editor.connection.state.documents
      : content.documents;
    this.uiDebug = uiDebug ?? createUiDebug();
    this.uiPick = uiPick ?? createUiPickStore();
    const pixel = () => {
      const render = this.app.tryGet(Render);
      const [view] = render?.views ?? [];
      return view?.kind === "2d" ? 1 / Math.hypot(view.matrix.a, view.matrix.b) : 1;
    };
    const shown: ShownWorld = {
      editor,
      app,
      get pixel() {
        return pixel();
      },
      get selection() {
        return editor.ui.state.selection;
      },
    };
    this.shapes = new EntityShapes(
      shown,
      app,
      () => ({ entities: this.entities }),
      () => editor.running.state.resolved,
      () => editor.extensions.state,
      "play",
    );
    this.spatialSelection = new SpatialSelection(
      editor,
      (id) => this.state.state.mode === "paused" && this.shapes.isEligible(id),
    );

    this.scope = scope;
    const reportSubscriberError = (error: unknown) => {
      // A candidate can still roll back. Accepted frames must reach every subscriber.
      if (this.pending) throw error;
      editor.report(error);
    };
    this.session = new PlaySession(
      {
        launch: this.launch,
        revision: this.revision,
        ...(prepared && { reproServiceGap: prepared.services.gap }),
        registry: content.registry,
        resolveAsset: assetResolver(editor.project, app),
        ...(hasProjectServer !== undefined ? { hasProjectServer } : {}),
        ...(initialRunEnv !== undefined ? { initialRunEnv } : {}),
        sceneAtStart: (f) => this.sceneAtStart(f),
        currentSceneFile: () => {
          const { active } = app.world.getResource(Library);
          const layout = active?.definition?.layout;
          if (typeof layout === "string") return layout;
          return (
            currentScene(app.world).file ??
            (this.launch.kind === "layout" ? this.launch.file : this.launch.id)
          );
        },
        onLiveUpdated: (resolved, before, edits, entities) => {
          this.entities = entities;
          this.view = { resolved, from, before, edits };
          if (!this.isDisposed && editor.running.state.edits === edits) {
            for (const notify of this.stageView()) notify?.(reportSubscriberError);
          }
        },
        onSubscriberError: reportSubscriberError,
        onRewindLog: (step) => {
          if (!this.pending?.repro) log.rewinds(step);
        },
        onReportError: (error) => {
          if (this.pending?.repro) throw toPlayRuntimeError(error);
          editor.report(toPlayRuntimeError(error));
        },
        onDrawPaused: () => this.drawSelection(),
        watchedEntities: () => this.editor.ui.state.selection,
        ...(onReconnectLive ? { onReconnectLive } : {}),
        ...(onRestartLive ? { onRestartLive } : {}),
        ...(onReplayNetworkCall ? { onReplayNetworkCall } : {}),
        closeScope: () => this.dispose(),
      },
      app,
      scope,
      timeline,
      new Store<PlayEdits["state"]>(prepared ? { list: [] } : publishedEdits.state),
      sandbox,
    );
  }

  get state(): Store<PlayState> {
    return this.session.state;
  }

  get edits() {
    return this.session.edits;
  }

  get timeline(): Timeline {
    return this.session.timeline;
  }

  get importedRepro(): TaktenRepro | null {
    return this.session.importedRepro;
  }

  get reproResult() {
    return this.session.reproResult;
  }

  takeOver(): void {
    this.lastTickMs = nowMs();
    this.session.takeOver();
  }

  async branchTrial(inputs: TrialSelection["inputs"]) {
    const trial = this.trial;
    if (!trial || this.timeline.inAttempt) throw new Error("Return to the original trial first");
    const next = trialInputs(trial.selection.fixture, inputs);
    const actions = trial.selection.fixture.actions;
    let at = this.timeline.first;
    for (; at < this.timeline.end; at++) {
      if (trial.get(at + 1)?.input !== actions[(next.get(at + 1) ?? 0) - 1]) break;
    }
    if (at >= this.timeline.end) throw new Error("Change a recorded input before branching");
    this.pause();
    const fault = await this.seekAsync(at);
    this.lastTickMs = nowMs();
    if (fault || this.isDisposed || this.timeline.step !== at || !this.session.takeOver(next))
      throw new Error("Cannot branch this recording at step " + at);
  }

  returnToOriginal(): void {
    this.session.returnToOriginal();
  }

  returnToLive(): void {
    this.lastTickMs = nowMs();
    this.session.returnToLive();
  }

  get sandboxStorage() {
    return this.session.sandboxStorage;
  }

  get sandboxFileStore() {
    return this.session.sandboxFileStore;
  }

  get sandboxClipboard() {
    return this.session.sandboxClipboard;
  }

  get fakeServices() {
    return this.session.fakeServices;
  }

  get saves() {
    return this.session.saves;
  }

  get liveDevGuard() {
    return this.session.liveDevGuard;
  }

  get dbBridge() {
    return this.session.dbBridge;
  }

  get defaultSandboxBackend(): "schema-mock" | "inproc-fullstack" {
    return this.session.defaultSandboxBackend;
  }

  get isDisposed(): boolean {
    return this.disposedPromise !== null || this.session.isDisposed;
  }

  ghostTrajectory(): GhostTrajectorySnapshot | null {
    return this.session.ghostTrajectory();
  }

  clearGhostTrajectory(): void {
    this.session.clearGhostTrajectory();
  }

  liveEntity(id: string): EntityId | undefined {
    return this.entities.get(id);
  }

  pausedOverlaps(): PausedOverlapReport {
    return this.session.pausedOverlaps();
  }

  pushOutOverlaps(): readonly MtvPushOutResult[] {
    return this.session.pushOutOverlaps();
  }

  attachRemoteRoomObserver(observer: RemoteRoomReplayController | null): void {
    this.session.attachRemoteRoomObserver(observer);
  }

  writeBackRestriction(): string | null {
    return this.session.writeBackRestriction();
  }

  isRemoteReadOnly(): boolean {
    return this.session.isRemoteReadOnly();
  }

  catchUpRemoteRoom(): boolean {
    return this.session.catchUpRemoteRoom();
  }

  attachTwoPlayerSandbox(sandbox: TwoPlayerRollbackSandbox | null): void {
    this.session.attachTwoPlayerSandbox(sandbox);
  }

  setTwoPlayerNetworkConditions(conditions: Partial<NetworkSliderConditions>): void {
    this.session.setTwoPlayerNetworkConditions(conditions);
  }

  exportRepro(): {
    readonly bundle: import("@takten/report").ReproV2;
    readonly json: string;
    readonly filename: string;
  } {
    const logs = this.log.state.state.entries
      .filter((entry) => entry.place === "play")
      .slice(-200)
      .map((entry) => {
        const step = stepOf(entry);
        return {
          level: entry.record.level,
          ...(step !== null ? { step } : {}),
          category: entry.record.category.join("."),
          message: entry.record.message.map(String).join(""),
        };
      });
    const result = this.session.exportRepro(logs);
    if (result.bundle.masterInputs.truncated || result.bundle.diagnostics.truncated) {
      this.editor.notices.add({
        type: "warning",
        title: t.play.reproTruncatedTitle,
        description: t.play.reproTruncatedDetail(
          result.bundle.firstStep,
          result.bundle.diagnostics.truncated,
        ),
      });
    }
    return result;
  }

  /** Begins to play in `scene`, or without one like a player, in `startScene` of `takten.json`. */
  static async open(
    editor: EditorService,
    container: HTMLElement,
    scene: SceneTarget | undefined,
    log: ConsoleLog,
    edits: PlayEdits,
    options?: PlaySelection & {
      readonly initialRunEnv?: EditorRunEnvState;
      readonly trial?: TrialSelection;
      readonly repro?: TaktenRepro;
    },
  ): Promise<PlayRun> {
    const { project } = editor;
    const input = await playInput(editor, options).catch((error: unknown) => {
      // Aborting an in-progress response body can produce a fresh AbortError.
      if (error instanceof DOMException && error.name === "AbortError")
        options?.signal?.throwIfAborted();
      throw error;
    });
    options?.signal?.throwIfAborted();
    const { documents: set, registry, data, assets } = input;
    const target = scene ?? project.startTarget ?? project.startScene;
    const launch = resolveSceneLaunch(
      project.game.scenes ?? [],
      [...set.keys()].filter((file) => documentKind(file) === "scene"),
      target,
      scene === undefined ? "project" : "direct",
    );
    const file =
      launch.kind === "layout" ? launch.file : launch.embedded ? undefined : launch.layout;
    const { repro } = options ?? {};
    const compiled = prepareProjectDocuments({ project, registry }, set);
    const { documents } = compiled;
    const simulation = captureSimulationAssets({
      data,
      dataKinds: editor.allDataKinds,
      assetsFolder: project.assetsFolder,
      scenes: documents,
    });
    if (!repro) compiled.publish();
    const verifiedContent = input;
    const frozen = freezeRunDataSnapshot(verifiedContent.snapshot);
    try {
      const prepare = (scope: Scope.Closeable) =>
        Effect.gen(function* () {
          const hashes = withLaunch(
            runHashes(
              {
                registry,
                project,
                documents: set,
                simulation,
                animations: input.animations,
                navigation3D: compiled.navigation3D,
              },
              scene,
              frozen,
            ),
            launch,
          );
          let serviceTime: Pick<App, "stepIndex" | "timelineEpoch"> = {
            stepIndex: 0,
            timelineEpoch: 0,
          };
          const currentStep = () => serviceTime.stepIndex;
          let prepared: PreparedImport | undefined;
          if (repro) {
            const mount = document.createElement("div");
            Object.assign(mount.style, {
              position: "absolute",
              inset: "0",
              visibility: "hidden",
            });
            container.appendChild(mount);
            yield* Effect.addFinalizer(() => Effect.sync(() => mount.remove()));
            prepared = {
              mount,
              publishDocuments: compiled.publish,
              services: createReproServices(repro, currentStep),
            };
          }
          const trial = options?.trial ? new ActionTrial(options.trial) : undefined;
          const isolated =
            prepared?.services ?? (trial ? createReproServices(undefined, currentStep) : undefined);
          const wiring = buildPlaySubpackageWiring(frozen, documents, project.codeLoaders);
          const basePlatform = yield* createPlatform(
            prepared?.mount ?? container,
            assets,
            project.generatedFiles,
            {
              ...wiring.platformOptions,
              codeHash: project.codeHash,
              ...(trial && { inputEnabled: () => false }),
              dataFiles: { ...wiring.platformOptions.dataFiles, ...input.animations },
              assetUrls: input.assetUrls,
            },
          );
          const sandboxStorage = createSandboxStorage();
          const sandboxFileStore = createSandboxFileStore();
          const sandboxClipboard = createSandboxClipboard();
          const timeline = new Timeline({
            ...(trial && { trial }),
            inputs: trial ? [...project.game.inputs, trial.resource] : project.game.inputs,
            ...hashes,
            registry,
          });
          const hasProjectServer = project.generatedFiles.some(
            (f) => f === ".takten/migrations.gen.ts" || f.endsWith("server.ts"),
          );

          let runRef: PlayRun | null = null;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (!runRef) timeline.dispose();
            }),
          );
          const initialRunEnv: EditorRunEnvState =
            repro || trial
              ? { mode: "sandbox", rpcBackend: "schema-mock" }
              : (options?.initialRunEnv ?? defaultRunEnvState(hasProjectServer));
          const liveDevGuard = createLiveDevGuard({
            initialState: initialRunEnv,
            currentStep,
            currentEpoch: () => serviceTime.timelineEpoch,
            onRecord: () => runRef?.bumpRevision(),
          });

          const sandboxHttp = createSandboxHttpInterceptor({
            getRunEnv: () => liveDevGuard.getState(),
            getRules: () => runRef?.getNetworkRules() ?? [],
            recordCall: (entry) => liveDevGuard.recordCall(entry),
          });
          const httpSend = isolated?.httpSend ?? createPlayHttpSend(sandboxHttp, liveDevGuard);
          const guardedConnectSocket = liveDevGuard.guardConnectSocket(basePlatform.connectSocket);
          const sandboxed = wrapPlatformWithSandbox(basePlatform, {
            storage: sandboxStorage,
            fileStore: sandboxFileStore,
            clipboard: sandboxClipboard,
            httpSend,
            connectSocket: isolated?.connectSocket ?? guardedConnectSocket,
          });
          if (isolated && typeof globalThis.fetch === "function") {
            const restore = installSandboxFetchGuard(sandboxHttp, globalThis, isolated.httpSend);
            yield* Effect.addFinalizer(() => Effect.sync(restore));
          }
          const dbBridge = isolated
            ? undefined
            : createSandboxDbBridge({
                postControl: (cmd, signal) =>
                  editor.service.post(
                    "/_sandbox/ctl",
                    cmd,
                    signal,
                  ) as Promise<SandboxControlResult>,
                onSnapshot: () => {
                  if (runRef && !runRef.isDisposed) runRef.bumpRevision();
                },
              });
          const { platform: playPlatform, plugin: dataFiles } = createPlaySubpackageDataFiles(
            editor,
            sandboxed.platform,
            frozen.assetSubpackages,
            input,
            simulation,
          );
          const loaded = new Set<string>();
          // Replay can switch scenes without waiting for the director to fetch the next room.
          if (repro) {
            const packages = new Set([
              ...Object.values(wiring.platformOptions.subpackages ?? {}),
              ...(wiring.platformOptions.codeSubpackages ?? []),
            ]);
            for (const name of packages) {
              if (project.game.startupSubpackages?.includes(name)) continue;
              yield* playPlatform.loadSubpackage(name);
              loaded.add(name);
            }
          }
          if (trial || (scene !== undefined && file !== undefined)) {
            const visitedScenes = new Set<string>(file ? [file] : []);
            const { subpackages: directPkgs, jsonAssets } = file
              ? collectRequiredSubpackagesForScene(file, documents, frozen)
              : { subpackages: [], jsonAssets: [] };
            const pendingPkgs = [...directPkgs];
            for (const path of trial?.selection.fixture.assets?.(trial.selection) ?? []) {
              const pkg = frozen.assetSubpackages[path] ?? frozen.subpackages[path];
              if (pkg) pendingPkgs.push(pkg);
            }
            const scannedJson = new Set<string>();
            const pendingJson = [...jsonAssets];
            while (pendingPkgs.length > 0 || pendingJson.length > 0) {
              if (pendingPkgs.length > 0) {
                const pkg = pendingPkgs.pop()!;
                if (!loaded.has(pkg)) {
                  loaded.add(pkg);
                  yield* playPlatform.loadSubpackage(pkg);
                }
                continue;
              }
              const jsonPath = pendingJson.pop()!;
              if (scannedJson.has(jsonPath)) continue;
              scannedJson.add(jsonPath);
              const text = yield* playPlatform
                .fetchText(jsonPath)
                .pipe(Effect.catch(() => Effect.succeed<string | null>(null)));
              if (!text) continue;
              try {
                const parsed = JSON.parse(text) as unknown;
                const strings = new Set<string>();
                extractAssetStrings(parsed, strings);
                for (const rawStr of strings) {
                  const candidates = new Set([
                    rawStr,
                    normalizeAssetPath(rawStr),
                    resolveRelativeJsonAsset(jsonPath, rawStr),
                  ]);
                  for (const s of candidates) {
                    const pkg = Object.hasOwn(frozen.assetSubpackages, s)
                      ? frozen.assetSubpackages[s]
                      : Object.hasOwn(frozen.subpackages, s)
                        ? frozen.subpackages[s]
                        : Object.hasOwn(frozen.sceneSubpackages, s)
                          ? frozen.sceneSubpackages[s]
                          : undefined;
                    if (pkg !== undefined && !loaded.has(pkg)) pendingPkgs.push(pkg);
                    if (s.endsWith(".json") && !scannedJson.has(s)) pendingJson.push(s);
                    if (
                      s.endsWith(".scene") &&
                      !visitedScenes.has(s) &&
                      Object.hasOwn(documents, s)
                    ) {
                      visitedScenes.add(s);
                      const nested = collectRequiredSubpackagesForScene(s, documents, frozen);
                      for (const nestedPkg of nested.subpackages) {
                        if (!loaded.has(nestedPkg)) pendingPkgs.push(nestedPkg);
                      }
                      for (const nestedJson of nested.jsonAssets) {
                        if (!scannedJson.has(nestedJson)) pendingJson.push(nestedJson);
                      }
                    }
                  }
                }
              } catch {
                // Ignore non-JSON payloads.
              }
            }
          }
          const effectiveWiring = withPreloadedSubpackages(wiring, documents, loaded);
          const sandboxPlugin: Plugin = {
            name: "editor.sandbox",
            build(b) {
              if (!b.hasService(FakeServicesControl)) {
                const fake = fakeServices();
                const overrideBuilder = Object.assign(Object.create(b), {
                  provide: b.override.bind(b),
                });
                fake.build(overrideBuilder as Parameters<Plugin["build"]>[0]);
              }
              b.startup((started) => {
                if (started.tryGet(Assets)) started.pinSceneAssets();
              });
              b.layer(
                Layer.effectDiscard(
                  Effect.gen(function* () {
                    const app = yield* CurrentApp;
                    if (repro) app.setExecutionPhase("paused_idle");
                    serviceTime = app;
                    // A response can arrive after the World that owns the clock has closed.
                    yield* Effect.addFinalizer(() =>
                      Effect.sync(() => {
                        serviceTime = {
                          stepIndex: app.stepIndex,
                          timelineEpoch: app.timelineEpoch,
                        };
                      }),
                    );
                    const regOpt = yield* Effect.serviceOption(SandboxRegistry);
                    if (Option.isSome(regOpt)) {
                      const reg = regOpt.value;
                      const cleanups = [
                        reg.register(sandboxStorage),
                        reg.register(sandboxFileStore),
                        reg.register(sandboxClipboard),
                        ...(isolated ? [reg.register(isolated.participant)] : []),
                      ];
                      yield* Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          for (const unregister of cleanups) unregister();
                        }),
                      );
                    }
                    if (!isolated && typeof globalThis.fetch === "function") {
                      const restoreFetch = installSandboxFetchGuard(sandboxHttp, globalThis);
                      yield* Effect.addFinalizer(() => Effect.sync(restoreFetch));
                    }
                  }),
                ),
              );
            },
          };

          const uiDebug = createUiDebug();
          const uiPick = createUiPickStore();
          const game = yield* createGameApp(
            project.game,
            {
              app: {
                ...collisionOptions(project, registry),
                ...(trial && { seed: trial.selection.seed }),
                ...(options?.repro !== undefined
                  ? { seed: options.repro.seed, stepRate: options.repro.stepRate }
                  : {}),
                defaultPlugins: [savesPlugin({ sandbox: true })],
              },
              plugins: [
                logPlugin,
                dataFiles,
                ...(trial ? [trial.plugin] : []),
                ...timeline.plugins,
                editorDebugPlugin(playPlatform, { uiDebug }),
                uiPickOverlayPlugin(uiDebug, uiPick),
                sandboxPlugin,
              ],
              documents: effectiveWiring.playDocuments,
              loadAllScenes: repro !== undefined,
              validateBuilder: compiled.validateBuilder,
              ...(compiled.navigation3D && { navigation3D: compiled.navigation3D }),
              ...(effectiveWiring.scenesInSubpackages
                ? { scenesInSubpackages: effectiveWiring.scenesInSubpackages }
                : {}),
              startScene: target,
              asked: scene !== undefined,
              names: registry.nameLists,
              playedByCode: input.playedByCode,
              ...(verifiedContent.meta.tables.length > 0 ||
              Object.keys(frozen.mainTables).length > 0
                ? { tablesData: frozen.mainTables }
                : {}),
              ...(frozen.sourceLocale !== null && frozen.sourceCatalog !== null
                ? {
                    i18nSourceCatalog: {
                      locale: frozen.sourceLocale,
                      catalog: frozen.sourceCatalog,
                    },
                  }
                : {}),
            },
            launch,
          ).pipe(Effect.provideService(Platform, playPlatform));

          if (repro) checkReproSetup(game.app, repro, hashes, game.launch);
          else log.configure();
          const appAssets = game.app.tryGet(Assets);
          if (appAssets && repro) yield* appAssets.whenLoaded();
          else if (appAssets) {
            yield* appAssets
              .whenLoaded()
              .pipe(
                Effect.catch((error) =>
                  Effect.sync(() => editor.report(toPlayRuntimeError(error))),
                ),
              );
          }
          const { file: from } = editor.ui.state;
          const content = { documents: set, data, registry, simulation };
          const replayNetworkCall = async (record: NetworkCallRecord): Promise<void> => {
            const headers: Record<string, string> = record.idempotencyKey
              ? { "Idempotency-Key": record.idempotencyKey }
              : {};
            if (record.channel === "HttpApi") {
              const url = record.tag.replace(/^(GET|POST|PUT|PATCH|DELETE)\s+/, "");
              const method = record.method ?? "POST";
              if (method === "PATCH") {
                const body =
                  typeof record.payload === "string"
                    ? record.payload
                    : JSON.stringify(record.payload ?? {});
                await sandboxHttp.executeForFetch({ url, method, data: body });
                return;
              }
              await runEditorPromise(
                httpSend(
                  method === "GET" || method === "DELETE"
                    ? { url, method, header: headers }
                    : {
                        url,
                        method,
                        header: headers,
                        data:
                          typeof record.payload === "string"
                            ? record.payload
                            : JSON.stringify(record.payload ?? {}),
                      },
                ).pipe(Effect.ignore),
              );
              return;
            }
            if (record.channel === "RoomPacket") {
              if (
                !liveDevGuard.guardOutboundPacket({
                  tag: record.tag,
                  payload: record.payload,
                })
              ) {
                return;
              }
              liveDevGuard.recordCall({
                channel: "RoomPacket",
                tag: record.tag,
                payload: record.payload,
                ok: false,
                dryRun: false,
                durationMs: 0,
                errorTag: "ReplayUnsupported",
                errorMessage: "WebSocket packet replay requires an active live socket.",
              });
              return;
            }
            const interceptExit = await runEditorPromise(
              Effect.exit(
                liveDevGuard.interceptRpcCall({
                  tag: record.tag,
                  payload: record.payload,
                  ...(record.channel === "Stream" ? { channel: "Stream" } : { channel: "Unary" }),
                  headers,
                  ...(record.idempotencyKey ? { idempotencyKey: record.idempotencyKey } : {}),
                }),
              ),
            );
            if (Exit.isFailure(interceptExit)) return;
            if (liveDevGuard.getState().mode === "live-dev") {
              liveDevGuard.recordCall({
                channel: record.channel,
                tag: record.tag,
                payload: record.payload,
                ok: false,
                dryRun: false,
                durationMs: 0,
                errorTag: "LiveDevReplayUnavailable",
                errorMessage:
                  "RPC replay targets the sandbox endpoint and is disabled in Live Dev mode.",
                ...(record.idempotencyKey !== undefined && {
                  idempotencyKey: record.idempotencyKey,
                }),
              });
              return;
            }
            const rpcRes = (await editor.service
              .post("/_sandbox/rpc", {
                tag: record.tag,
                payload: record.payload,
                timelineEpoch: game.app.timelineEpoch,
                headers,
              })
              .catch((err) => ({
                ok: false,
                durationMs: 0,
                sqlDurationMs: 0,
                errorTag: "ReplayError",
                errorMessage: err instanceof Error ? err.message : String(err),
              }))) as {
              readonly ok: boolean;
              readonly value?: unknown;
              readonly durationMs?: number;
              readonly sqlDurationMs?: number;
              readonly errorTag?: string;
              readonly errorMessage?: string;
            };
            liveDevGuard.recordCall({
              channel: record.channel,
              tag: record.tag,
              payload: record.payload,
              response: rpcRes.value,
              ok: rpcRes.ok,
              dryRun: false,
              durationMs: rpcRes.durationMs ?? 0,
              ...(rpcRes.sqlDurationMs !== undefined && { sqlDurationMs: rpcRes.sqlDurationMs }),
              ...(rpcRes.errorTag !== undefined && { errorTag: rpcRes.errorTag }),
              ...(rpcRes.errorMessage !== undefined && { errorMessage: rpcRes.errorMessage }),
              ...(record.idempotencyKey !== undefined && {
                idempotencyKey: record.idempotencyKey,
              }),
            });
          };

          trial?.open(game.app);
          if (trial && appAssets) yield* appAssets.whenLoaded();
          const run = new PlayRun(
            editor,
            game.app,
            scope,
            timeline,
            log,
            edits,
            game.launch,
            input.revision,
            from,
            content,
            frozen,
            {
              storage: sandboxStorage,
              fileStore: sandboxFileStore,
              clipboard: sandboxClipboard,
              liveDevGuard,
              ...(dbBridge && { dbBridge }),
            },
            undefined,
            undefined,
            isolated ? undefined : replayNetworkCall,
            !isolated && hasProjectServer,
            initialRunEnv,
            uiDebug,
            uiPick,
            prepared,
          );
          runRef = run;
          // Withdraw the Inspector before cancellation callbacks, then notify observers
          // after the session has fixed its permissions for the remaining finalizers.
          yield* Effect.addFinalizer(() => Effect.sync(() => run.releaseView()));
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              const notify =
                editor.running.state.edits === run.edits
                  ? editor.running.stage({ resolved: null, from: null, before: null, edits: null })
                  : undefined;
              try {
                run.session.release();
              } finally {
                notify?.((error) => editor.report(error));
              }
            }),
          );
          const render = game.app.tryGet(Render);
          const physics = game.app.tryGet(Physics3D);
          if (render instanceof PixiRender && render.spatial.kind === "rendered") {
            if (physics) {
              const { PhysicsInspector } = yield* Effect.promise(
                () => import("./physicsInspector"),
              );
              run.physicsInspector = new PhysicsInspector(
                render,
                game.app.world,
                physics,
                run.edits,
              );
            }
            const nav = game.app.tryGet(Navigation3D);
            if (nav) run.navigationInspector = new Store({ enabled: false, nav, render });
          }
          if (repro) {
            const recording = decodeTaktenReproRecording(repro);
            yield* Effect.promise((signal) => run.session.verifyImport(repro, recording, signal));
            yield* Effect.promise((signal) =>
              run.session.importReproRecording(repro, recording, signal),
            );
          } else if (dbBridge) {
            yield* Effect.promise((signal) =>
              dbBridge.resetRun(
                crypto.randomUUID(),
                game.app.options.seed ?? 1,
                game.app.timelineEpoch,
                signal,
              ),
            );
            const inspect = (step: number) => {
              void dbBridge.inspectStep(step).catch((error) => {
                if (!run.isDisposed) editor.report(error);
              });
            };
            run.registerSeekHook(async (ctx) => {
              const restored = await dbBridge.restoreForSeek(
                ctx.targetStep,
                ctx.timelineEpoch,
                ctx.signal,
              );
              // What the devtools show of it follows when it comes: the run does not wait for a view.
              if (!restored)
                throw new Error(`[sandbox] no current checkpoint for step ${ctx.targetStep}`);
              inspect(ctx.targetStep);
            });
            inspect(0);
          }
          if (!repro) {
            yield* drawFirstFrame(playPlatform.clock, () => {
              run.stepFrame(0);
              const { fault, drawError } = run.state.state;
              return !render?.pending || fault !== null || drawError !== null;
            });
          }
          return run;
        });
      const signal = options?.signal;
      return await openScopedEditor(
        (scope) =>
          prepare(scope).pipe(
            // Return the caller's cancellation reason only after all finalizers succeeded.
            Effect.onErrorIf(
              (cause) => signal?.aborted === true && Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.andThen(
                  Scope.close(scope, Exit.failCause(cause)),
                  Effect.fail(signal?.reason),
                ),
            ),
          ),
        signal,
      );
    } catch (error) {
      if (options?.signal?.aborted && error === options.signal.reason) throw error;
      throw toPlayRuntimeError(error);
    }
  }

  /** Freeze the frame pump without changing history, play mode or the current cursor. */
  suspendFrames(): () => void {
    // Keep the next tick scheduled until the game's phase listeners accept the pause.
    this.app.setExecutionPhase("paused_idle");
    cancelAnimationFrame(this.frameRequest);
    this.frameRequest = 0;
    return () => {
      if (this.isDisposed) return;
      this.lastTickMs = nowMs();
      this.frameRequest = requestAnimationFrame(this.tick);
    };
  }

  /** @internal Publish the run's current frame and pending edits together, including on rollback. */
  stageView() {
    if (!this.view) throw new Error("[play] missing prepared frame");
    return [this.editor.running.stage(this.view), this.publishedEdits.stage(this.edits.snapshot)];
  }

  activate(): void {
    const stage = this.pending;
    if (!stage || this.isDisposed) throw new Error("[play] no run ready to activate");
    if (stage.repro) {
      this.log.configure();
      stage.repro.publishDocuments();
      stage.repro.mount.style.visibility = "";
    }
    this.lastTickMs = nowMs();
    this.frameRequest = requestAnimationFrame(this.tick);
    this.pending = undefined;
  }

  registerSeekHook(hook: PrepareSeekHook): () => void {
    return this.session.registerSeekHook(hook);
  }

  whenSeekReady(): Promise<void> {
    return this.session.whenSeekReady();
  }

  setEditScope(mode: EditScopeMode): void {
    this.session.setEditScope(mode);
  }

  switchToLiveDev(): void {
    this.session.switchToLiveDev();
  }

  switchToSandbox(rpcBackend: "schema-mock" | "inproc-fullstack"): void {
    this.session.switchToSandbox(rpcBackend);
  }

  reconnectLiveDev(): boolean {
    return this.session.reconnectLiveDev();
  }

  restartLiveDev(): void {
    this.session.restartLiveDev();
  }

  replayNetworkCall(record: NetworkCallRecord): Promise<void> {
    return this.session.replayNetworkCall(record);
  }

  getNetworkRules(): readonly NetworkEndpointRule[] {
    return this.session.getNetworkRules();
  }

  upsertNetworkRule(rule: NetworkEndpointRule): void {
    this.session.upsertNetworkRule(rule);
  }

  removeNetworkRule(tag: string): void {
    this.session.removeNetworkRule(tag);
  }

  captureDbCheckpoint(): Promise<void> {
    return this.session.captureDbCheckpoint();
  }

  refreshDbInspect(): Promise<void> {
    return this.session.refreshDbInspect();
  }

  getServicePresets(): Readonly<Partial<Record<PlatformContractId, ServiceOutcomePreset>>> {
    return this.session.getServicePresets();
  }

  applyServicePreset(contractId: PlatformContractId, preset: ServiceOutcomePreset): void {
    this.session.applyServicePreset(contractId, preset);
  }

  bumpRevision(): void {
    this.session.bumpRevision();
  }

  clearStorageFaultsAndReset(): void {
    this.session.clearStorageFaultsAndReset();
  }

  get speed(): PlaySpeed {
    return this.speedState.state.speed;
  }

  setSpeed(speed: PlaySpeed): void {
    if (this.speedState.state.speed === speed) return;
    this.speedState.set({ speed });
  }

  pause(): void {
    this.session.pause();
  }

  resume(): void {
    if (this.restartRequired) return;
    this.spatialSelection.cancel();
    this.lastTickMs = nowMs();
    this.session.resume();
  }

  stepOnce(): StepFault | null {
    if (this.restartRequired) return null;
    return this.session.stepOnce();
  }

  /** Steps of a second of the game. */
  get stepRate(): number {
    return this.app.options.stepRate ?? 60;
  }

  canStepBackward(): boolean {
    if (this.isRemoteReadOnly()) return false;
    const lifecycle = this.state.state.lifecycle;
    const { first, end } = this.timeline;
    const step =
      lifecycle?.kind === "scrubbing" || lifecycle?.kind === "scrub-slice"
        ? lifecycle.target
        : this.timeline.step;
    return end > first && step > first && step > 0;
  }

  /**
   * `count` steps forward, or back with a negative one. One step forward is played so that it can be heard; more of
   * them are jumped over as far as they are recorded, and played from there.
   */
  stepBy(count: number): StepFault | null {
    if (this.restartRequired) return null;
    return this.session.stepBy(count);
  }

  private refreshPresentation() {
    const { documents } = this.editor.connection.state;
    if (!this.app.hasPresentation || documents === this.inspectedDocuments) return;
    this.inspectedDocuments = documents;
    try {
      const scene = refreshPlayScene(
        this.app,
        documents,
        this.content.registry,
        this.content.simulation,
      );
      if (!scene) return;
      this.scenes.set(scene.file, scene);
      this.restartRequired = undefined;
      this.spatialSelection.cancel();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      this.pause();
      this.restartRequired = error;
      this.state.set({ drawError: error });
    }
  }

  stepFrame(dtSeconds?: number): void {
    this.refreshPresentation();
    if (this.restartRequired) return;
    const now = nowMs();
    const rawDt = dtSeconds ?? Math.min(0.25, Math.max(0, (now - this.lastTickMs) / 1000));
    this.lastTickMs = now;
    this.session.stepFrame(scalePlayFrameDt(rawDt, this.speedState.state.speed));
  }

  seek(step: number): StepFault | null {
    return this.session.seek(step);
  }

  seekAsync(step: number): Promise<StepFault | null> {
    return this.session.seekAsync(step);
  }

  requestSeek(step: number): void {
    this.session.requestSeek(step);
  }

  beginScrub(): void {
    this.session.beginScrub();
  }

  endScrub(): void {
    this.session.endScrub();
  }

  select(x: number, y: number, click: { readonly add: boolean; readonly clicks: number }): void {
    const { editor, shapes, lastClick, from } = this;
    const render = this.app.tryGet(Render);
    if (!render) return;
    if (from !== null) editor.open(from, { recordHistory: false });
    this.spatialSelection.cancel();
    const view = viewAt(render.views, x, y);
    if (!view) return;
    if (view.kind === "3d") {
      this.lastClick = null;
      void editor.attempt(
        this.spatialSelection.pick(
          render.spatial,
          view,
          this.app.world,
          x,
          y,
          click.add,
          (entity) => {
            if (this.state.state.mode !== "paused") return;
            for (const [id, current] of this.entities) {
              if (current === entity && shapes.isEligible(id)) return id;
            }
            return undefined;
          },
          this.state.state.mode === "paused" ? this.app : undefined,
        ),
      );
      return;
    }
    const isSamePlace =
      lastClick !== null && Math.hypot(x - lastClick.x, y - lastClick.y) <= CLICK_RANGE;
    this.lastClick = { x, y };
    const at = render.screenToWorld(x, y, view);
    selectAt(
      { editor, shapes: shapes.forView(view) },
      { ...at, ...click, isSamePlace },
      editor.ui.state.selection,
    );
    this.session.setGhostWatchedEntities(editor.ui.state.selection);
  }

  dispose(): Promise<void> {
    if (this.disposedPromise) return this.disposedPromise;
    // Inspectors can reenter dispose from the first finalizer. Every caller waits for the
    // same close, including the play session and asynchronous backends.
    let waitFor!: (closing: Promise<void>) => void;
    this.disposedPromise = new Promise((resolve) => {
      waitFor = resolve;
    });
    waitFor(runEditorPromise(Scope.close(this.scope, Exit.void)));
    return this.disposedPromise;
  }

  private releaseView(): void {
    if (typeof cancelAnimationFrame === "function" && this.frameRequest !== 0) {
      cancelAnimationFrame(this.frameRequest);
    }
    this.uiDebug.setTarget(undefined, undefined);
    this.spatialSelection.cancel();
    this.physicsInspector?.dispose();
    this.uiPick.set({ active: false, hoveredId: null, selectedId: null });
  }

  private readonly tick = (): void => {
    if (this.isDisposed) return;
    this.frameRequest = requestAnimationFrame(this.tick);
    this.stepFrame();
  };

  private drawSelection(): void {
    const render = this.app.tryGet(Render);
    if (!render) return;
    this.session.setGhostWatchedEntities(this.editor.ui.state.selection);
    const [view] = render.views;
    if (view?.kind === "3d") return;
    const pixel = view ? 1 / Math.hypot(view.matrix.a, view.matrix.b) : 1;
    const action = this.trial?.get(this.app.stepIndex);
    for (const volume of action?.colliders ?? [])
      render.debug.circle(volume.x, volume.y, volume.radius, {
        color: canvasColor.collision,
        width: 2 * pixel,
      });
    for (const volume of action?.damage ?? [])
      render.debug.circle(volume.x, volume.y, volume.radius, {
        color: canvasColor.accent,
        width: 2 * pixel,
      });
    drawGhostTrajectory(render.debug, this.session.ghostTrajectory(), pixel);
    drawPhysicsOverlaps(render.debug, this.session.pausedOverlaps(), pixel);
    const open = this.editor.document;
    if (open.kind !== "ok" || !open.live) return;
    for (const id of this.editor.selected.map((entity) => entity.id)) {
      const corners = this.shapes.frame(id);
      if (!corners) continue;
      const points = corners.flatMap(({ x, y }) => [x, y]);
      render.debug.path(points, true, { color: canvasColor.accent, width: 2 });
    }
  }

  private sceneAtStart(file: string): ResolvedDocument {
    let scene = this.scenes.get(file);
    if (!scene) {
      scene = this.content.documents.has(file)
        ? resolveDocument(this.content.documents, this.content.registry, file)
        : { file, entities: new Map(), instances: new Map(), root: null, diagnostics: [] };
      this.scenes.set(file, scene);
    }
    return scene;
  }

  isOutdated(now: Content): boolean {
    const differs = <T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>) =>
      a !== b && (a.size !== b.size || [...a].some(([file, content]) => b.get(file) !== content));
    return differs(this.content.documents, now.documents) || differs(this.content.data, now.data);
  }
}
