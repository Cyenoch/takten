import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { SourceMap } from "node:module";
import {
  definePlugin,
  ENGINE_ROOT,
  ProjectServiceKey,
  ServerServiceKey,
  type DuplicateRegistrationError,
} from "@takten/tools-host";
import { Effect, Layer, Result, Schema, type Scope } from "effect";
import launchEditor from "launch-editor";

import { decodeStrictJsonBody, refusePostRequest } from "./authGuard";

/** One call in the code of the project or the engine. */
export interface SourceFrame {
  /** Where it is in the bundle, to open it. */
  readonly at: string;
  readonly name: string;
  /** Relative to the project, or `engine/` and the path inside the engine. */
  readonly file: string;
  readonly line: number;
  readonly column?: number;
}

export interface SourceStack {
  /** The line to look at first. */
  readonly main: SourceFrame | null;
  readonly frames: readonly SourceFrame[];
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const stackSchema = Schema.Struct({
  stack: Schema.String.check(Schema.isMaxLength(50_000)),
});
/** A call in the bundle, or a file of the project that nothing in the editor shows. */
const openSchema = Schema.Union([
  Schema.Struct({ at: Schema.String }),
  Schema.Struct({
    file: Schema.String,
    line: Schema.optional(PositiveInt),
    column: Schema.optional(PositiveInt),
  }),
]);
type OpenBody = Schema.Schema.Type<typeof openSchema>;

const POSITION = /\/code\/([\w.-]+\.js)(?:\?[^:#\s)]*)?(?:#[^:\s)]*)?:(\d+):(\d+)/;
const MAP = "sourceMappingURL=data:application/json;base64,";

const inside = (root: string, file: string): string | null => {
  const path = relative(root, file);
  return path.startsWith("..") || isAbsolute(path) ? null : path.replaceAll("\\", "/");
};

const canonical = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

/**
 * Resolves `candidate` to its real path on disk and verifies it is an existing regular file contained
 * inside one of the allowed `roots` (after following symlinks).
 */
function resolveContainedFile(candidate: string, roots: readonly string[]): string | null {
  const real = canonical(candidate);
  if (real === null) return null;
  try {
    if (!statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  for (const root of roots) {
    const realRoot = existsSync(root) ? canonical(root) : null;
    if (realRoot !== null && inside(realRoot, real) !== null) return real;
  }
  return null;
}

export interface SourceRoutes {
  readonly origin: string;
  readonly token: string;
  /** A script of the page, by name. */
  readonly code: (name: string) => Blob | undefined;
}

/** Registers `/_editor/stack` and `/_editor/open` for the caller's `Scope`. */
export const mountSourceRoutes = ({
  origin,
  token,
  code,
}: SourceRoutes): Effect.Effect<
  void,
  DuplicateRegistrationError,
  Scope.Scope | ProjectServiceKey | ServerServiceKey
> =>
  Effect.gen(function* () {
    const projectService = yield* ProjectServiceKey;
    const server = yield* ServerServiceKey;
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const currentRoot = async () => (await runPromise(projectService.current)).root;
    const maps = new WeakMap<Blob, Promise<SourceMap | null>>();
    const read = async (script: Blob) => {
      const text = await script.text();
      const at = text.lastIndexOf(MAP);
      if (at < 0) return null;
      return new SourceMap(
        JSON.parse(Buffer.from(text.slice(at + MAP.length).trim(), "base64").toString()),
      );
    };
    /** Null for code without a source, e.g. what the bundler adds. */
    const locate = async (position: string) => {
      const [, name = "", line, column] = POSITION.exec(position) ?? [];
      const script = code(name);
      if (!script) return null;
      let map = maps.get(script);
      if (!map) maps.set(script, (map = read(script)));
      const found = (await map)?.findEntry(Number(line) - 1, Number(column) - 1);
      if (!found || !("originalSource" in found)) return null;
      return {
        path: resolve(found.originalSource),
        line: found.originalLine + 1,
        column: found.originalColumn + 1,
      };
    };
    const auth = { origin, token };
    const route = <A>(
      path: string,
      schema: Schema.Decoder<A, never>,
      answer: (body: A) => Promise<Response>,
    ) =>
      server.route(
        path,
        async (request) => {
          const refused = refusePostRequest(request, auth);
          if (refused) return refused;
          const parsed = await decodeStrictJsonBody(request, schema);
          return Result.isSuccess(parsed) ? answer(parsed.success) : parsed.failure;
        },
        "source-routes",
      );

    yield* route("/_editor/stack", stackSchema, async ({ stack }) => {
      const root = await currentRoot();
      const realRoot = canonical(root) ?? root;
      const realEngine = canonical(ENGINE_ROOT) ?? ENGINE_ROOT;
      const frames: (SourceFrame & { readonly own: boolean })[] = [];
      for (const call of stack.split("\n")) {
        const at = POSITION.exec(call)?.[0];
        const place = at === undefined ? null : await locate(at);
        if (at === undefined || !place || /[/\\]node_modules[/\\]/.test(place.path)) continue;
        const real = canonical(place.path) ?? place.path;
        const own = inside(realRoot, real);
        const engine = inside(realEngine, real);
        // What logs is never what the message is about.
        if (engine?.startsWith("log/") || engine?.startsWith("tools/editor/src/client/console/"))
          continue;
        const file = own ?? (engine === null ? place.path : `engine/${engine}`);
        const name = /^\s*at (?:async )?(?:new )?([\w$.<>[\] ]+) \(|^([\w$.]+)@/.exec(call);
        frames.push({
          at,
          name: name?.[1] ?? name?.[2] ?? "",
          file,
          line: place.line,
          column: place.column,
          own: own !== null,
        });
      }
      const main = frames.find(({ own }) => own) ?? frames[0] ?? null;
      return Response.json({ main, frames } satisfies SourceStack);
    });
    /** For the code editor, with the line if there is one. */
    const placeOf = async (body: OpenBody): Promise<string | null> => {
      const root = await currentRoot();
      if ("at" in body) {
        const place = await locate(body.at);
        if (!place) return null;
        const contained = resolveContainedFile(place.path, [root, ENGINE_ROOT]);
        return contained === null ? null : `${contained}:${place.line}:${place.column}`;
      }
      const inEngine = body.file.startsWith("engine/");
      const base = inEngine ? ENGINE_ROOT : root;
      const candidate = resolve(base, inEngine ? body.file.slice("engine/".length) : body.file);
      const contained = resolveContainedFile(candidate, [base]);
      if (contained === null) return null;
      if (body.line === undefined) return contained;
      return body.column === undefined
        ? `${contained}:${body.line}`
        : `${contained}:${body.line}:${body.column}`;
    };
    yield* route("/_editor/open", openSchema, async (body) => {
      const place = await placeOf(body);
      if (place === null) return new Response("There is no such source file", { status: 404 });
      const failed = await new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (error: string | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(error);
        };
        // `launch-editor` detects running IDEs and honors `LAUNCH_EDITOR`, but only reports errors via callback.
        // Immediate spawn failures (`ENOENT` / sync errors) fire well within 80ms; unref avoids pinning the loop.
        const timer = setTimeout(() => finish(null), 80);
        timer.unref?.();
        launchEditor(place, (_file, reason) => finish(reason ?? "unknown"));
      });
      if (failed === null) return new Response(null, { status: 204 });
      return new Response(`Set LAUNCH_EDITOR to a code editor: ${failed}`, { status: 500 });
    });
  });

/** Leads from the bundled code to the files it was made of. */
export const sourceRoutes = (options: SourceRoutes) =>
  definePlugin({
    name: "source-routes",
    requires: [ProjectServiceKey, ServerServiceKey],
    layer: () => Layer.effectDiscard(mountSourceRoutes(options)),
  });
