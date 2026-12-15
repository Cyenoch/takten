import type { LiveSession } from "@takten/session";
import {
  definePlugin,
  ProjectServiceKey,
  ServerServiceKey,
  type DuplicateRegistrationError,
  type ProjectNotOpenError,
} from "@takten/tools-host";
import { Effect, Layer, Result, Schema, type Scope } from "effect";

import { decodeStrictJsonBody, refusePostRequest } from "./authGuard";
import { getGitStatus, showGitDiff } from "./git";

const NO_STORE = { "Cache-Control": "no-store" };

const GitStatusBody = Schema.Struct({}).check(
  Schema.makeFilter((v) => Object.keys(v).length === 0 || "Expected no excess property"),
);

const GitShowBody = Schema.Struct({
  file: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  mode: Schema.Literals(["working-vs-staged", "working-vs-head", "staged-vs-head"]),
});

export interface GitRoutesOptions {
  readonly session: LiveSession;
}

/**
 * Mounts strictly read-only Git routes (`/_editor/git/status`, `/_editor/git/show`)
 * guarded by `authGuard` (Host + Origin + Bearer) and strict Effect Schema decoding.
 */
export const mountGitRoutes = ({
  session,
}: GitRoutesOptions): Effect.Effect<
  void,
  ProjectNotOpenError | DuplicateRegistrationError,
  Scope.Scope | ProjectServiceKey | ServerServiceKey
> =>
  Effect.gen(function* () {
    const projectService = yield* ProjectServiceKey;
    const server = yield* ServerServiceKey;
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const origin = new URL(session.url).origin;
    const auth = { origin, token: session.token };
    const owner = "git-routes";

    const currentRoot = async () => (await runPromise(projectService.current)).root;

    const post = <A>(
      path: string,
      schema: Schema.Decoder<A, never>,
      handler: (body: A, root: string, request: Request) => Promise<Response>,
    ) =>
      server.route(
        path,
        async (request) => {
          const refused = refusePostRequest(request, auth);
          if (refused) return refused;
          const parsed = await decodeStrictJsonBody(request, schema);
          if (Result.isFailure(parsed)) return parsed.failure;
          const root = await currentRoot();
          return handler(parsed.success, root, request);
        },
        owner,
      );

    yield* post("/_editor/git/status", GitStatusBody, async (_body, root, request) => {
      const state = await getGitStatus(root, { signal: request.signal });
      return Response.json(state, { headers: NO_STORE });
    });

    yield* post("/_editor/git/show", GitShowBody, async ({ file, mode }, root, request) => {
      const outcome = await showGitDiff(root, file, mode, { signal: request.signal });
      if (!outcome.ok) {
        return Response.json(
          { ok: false, code: outcome.code, error: outcome.message },
          { status: outcome.status, headers: NO_STORE },
        );
      }
      return Response.json(outcome, { headers: NO_STORE });
    });
  });

export const gitRoutes = (options: GitRoutesOptions) =>
  definePlugin({
    name: "git-routes",
    requires: [ProjectServiceKey, ServerServiceKey],
    layer: () => Layer.effectDiscard(mountGitRoutes(options)),
  });
