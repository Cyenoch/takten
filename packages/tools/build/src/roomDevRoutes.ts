import { readBoundedBodyBytes, loopbackBodyErrorResponse } from "@takten/tools-host";
import { Effect, Result, Schema } from "effect";
import {
  authorizeRoomDevAction,
  decodeRoomDevPeerReport,
  ROOM_DEV_ROUTE_BASE,
  RoomDevActionRequestSchema,
  RoomDevReconnectRequestSchema,
  type RoomDevController,
} from "./roomDev";
import { pairedPeerFrameHead } from "./roomDevPage";
import type { DevServerServices } from "./services";
import type { DevBuild } from "./devPage";

const NO_STORE = { "Cache-Control": "no-store" };
const invalidAction = () =>
  Response.json({ error: "invalid_action_request" }, { status: 400, headers: NO_STORE });
const staleRound = () =>
  Response.json(
    { error: "stale_round", reason: "Round expired" },
    { status: 410, headers: NO_STORE },
  );

async function readBoundedJsonBody(request: Request) {
  const bytes = await readBoundedBodyBytes(request, { maxBytes: 8192 });
  if (Result.isFailure(bytes))
    return { ok: false as const, response: loopbackBodyErrorResponse(bytes.failure) };
  try {
    return {
      ok: true as const,
      body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.success)) as unknown,
    };
  } catch {
    return {
      ok: false as const,
      response: Response.json({ error: "invalid_json" }, { status: 400, headers: NO_STORE }),
    };
  }
}

export const registerRoomRoutes = Effect.fn("Dev.roomRoutes")(function* (
  services: DevServerServices,
  roomDev: RoomDevController,
  ensureCurrentGameBuild: () => Promise<DevBuild>,
) {
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  yield* services.server.route(
    ROOM_DEV_ROUTE_BASE + "/session",
    (request) => {
      const grant = request.method === "POST" && roomDev.authorizePage(request);
      if (!grant) return new Response(null, { status: 403 });
      return Response.json(grant, { headers: { ...NO_STORE, "Set-Cookie": roomDev.viewCookie } });
    },
    "room-dev-routes",
  );
  yield* services.server.route(
    ROOM_DEV_ROUTE_BASE + "/events",
    (request) => {
      if (!roomDev.ownsViews(request)) return new Response(null, { status: 403 });
      let unsubscribe: () => void;
      const stream = new ReadableStream<string>({
        start(client) {
          client.enqueue("retry: 250\n\n");
          unsubscribe = roomDev.subscribe((phase, status, decision) => {
            client.enqueue(
              "data: " + JSON.stringify({ room: { phase, status, decision } }) + "\n\n",
            );
            if (phase === "ended") client.close();
          });
        },
        cancel() {
          unsubscribe();
        },
      });
      return new Response(stream, {
        headers: { ...NO_STORE, "Content-Type": "text/event-stream" },
      });
    },
    "room-dev-routes",
  );
  yield* services.server.route(
    `${ROOM_DEV_ROUTE_BASE}/peer/*`,
    async (request, rest) => {
      const headers = { ...NO_STORE, "Content-Type": "text/html; charset=utf-8" };
      if (rest !== "A" && rest !== "B") {
        return new Response(null, { status: 404, headers: NO_STORE });
      }
      const url = new URL(request.url);
      const reqGen = url.searchParams.get("generation");
      if (reqGen === null || reqGen !== roomDev.generation) {
        return Response.json(
          { error: "stale_generation", generation: roomDev.generation },
          { status: 410, headers: NO_STORE },
        );
      }
      if (!roomDev.isAdmissionReady()) {
        return Response.json(
          { error: "paired_dev_starting", retryAfterMs: 250 },
          { status: 503, headers: { ...NO_STORE, "Retry-After": "1" } },
        );
      }
      if (!roomDev.ownsViews(request)) return new Response(null, { status: 403 });
      try {
        const build = await ensureCurrentGameBuild();
        const project = await runPromise(services.project.current);
        if (reqGen !== roomDev.generation || !roomDev.isAdmissionReady())
          return new Response(null, { status: 410 });
        const server = project.config.server;
        if (!server) return new Response(null, { status: 410 });
        const peerHead = pairedPeerFrameHead({
          peer: rest,
          round: roomDev.round,
          apiPrefix: server.apiPrefix,
          rpcPrefix: server.rpcPrefix,
          generation: roomDev.generation,
          wsPrefix: server.wsPrefix,
        });
        const html = build.html.includes("<head>")
          ? build.html.replace("<head>", `<head>\n    ${peerHead}`)
          : `${peerHead}\n${build.html}`;
        return new Response(html, { headers });
      } catch {
        roomDev.failGeneration(reqGen, "Game build failed");
        return new Response("Game build failed", { status: 500, headers });
      }
    },
    "room-dev-routes",
  );

  yield* services.server.route(
    `${ROOM_DEV_ROUTE_BASE}/manifest`,
    async (request) => {
      const url = new URL(request.url);
      const reqGen = url.searchParams.get("generation");
      if (reqGen !== null && reqGen !== roomDev.generation) {
        return Response.json(
          { error: "stale_generation", generation: roomDev.generation },
          { status: 410, headers: NO_STORE },
        );
      }
      if (!roomDev.isAdmissionReady() || roomDev.origin === undefined) {
        return Response.json(
          { error: "paired_dev_starting", retryAfterMs: 250 },
          { status: 503, headers: { ...NO_STORE, "Retry-After": "1" } },
        );
      }
      const project = await runPromise(services.project.current);
      if (!roomDev.isAdmissionReady() || (reqGen !== null && roomDev.generation !== reqGen))
        return new Response(null, { status: 410 });
      const serverCfg = project.config.server;
      return Response.json(
        {
          origin: roomDev.origin,
          generation: roomDev.generation,
          apiPrefix: serverCfg?.apiPrefix,
          rpcPrefix: serverCfg?.rpcPrefix,
          wsPrefix: serverCfg?.wsPrefix,
        },
        { headers: NO_STORE },
      );
    },
    "room-dev-routes",
  );

  yield* services.server.route(
    `${ROOM_DEV_ROUTE_BASE}/status`,
    async (request) => {
      const role = roomDev.authenticateRequest(request);
      if (role === null) {
        return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
      }
      if (request.method === "GET") {
        const url = new URL(request.url);
        const reqGen = url.searchParams.get("generation");
        if (reqGen !== null && reqGen !== roomDev.generation) {
          return Response.json(
            { error: "stale_generation", generation: roomDev.generation },
            { status: 410, headers: NO_STORE },
          );
        }
        return Response.json(roomDev.status(), { headers: NO_STORE });
      }
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405, headers: NO_STORE });
      }
      if (role === "observer") {
        return Response.json(
          {
            error: "observer_read_only",
            reason: "Read-only observer cannot mutate paired room status",
          },
          { status: 403, headers: NO_STORE },
        );
      }
      const parsed = await readBoundedJsonBody(request);
      if (roomDev.authenticateRequest(request) !== role) return new Response(null, { status: 401 });
      if (!parsed.ok) return parsed.response;
      const decoded = decodeRoomDevPeerReport(parsed.body);
      if (Result.isFailure(decoded)) {
        return Response.json(
          { error: "invalid_status_report", reason: decoded.failure },
          { status: 400, headers: NO_STORE },
        );
      }
      const outcome = roomDev.reportPeerStatus(decoded.success);
      if (!outcome.ok) {
        const statusCode =
          outcome.code === "stale_generation"
            ? 410
            : outcome.code === "mismatch"
              ? 409
              : outcome.code === "disposed"
                ? 503
                : 422;
        return Response.json(
          {
            error: outcome.code,
            reason: outcome.reason,
            ...(outcome.status !== undefined ? { status: outcome.status } : {}),
          },
          { status: statusCode, headers: NO_STORE },
        );
      }
      return Response.json(outcome.status, { headers: NO_STORE });
    },
    "room-dev-routes",
  );

  yield* services.server.route(
    `${ROOM_DEV_ROUTE_BASE}/reconnect`,
    async (request) => {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405, headers: NO_STORE });
      }
      const role = roomDev.authenticateRequest(request);
      if (role === null) {
        return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
      }
      const auth = authorizeRoomDevAction(role, "disconnect");
      if (!auth.allowed) {
        return Response.json(
          { error: "observer_read_only", reason: auth.reason },
          { status: 403, headers: NO_STORE },
        );
      }
      const parsed = await readBoundedJsonBody(request);
      if (roomDev.authenticateRequest(request) !== role) return new Response(null, { status: 401 });
      if (!parsed.ok) return parsed.response;
      const decoded = Schema.decodeUnknownResult(RoomDevReconnectRequestSchema)(parsed.body, {
        onExcessProperty: "error",
      });
      if (Result.isFailure(decoded)) {
        return Response.json(
          { error: "invalid_reconnect_request" },
          { status: 400, headers: NO_STORE },
        );
      }
      if (decoded.success.round !== roomDev.round) return staleRound();
      const result = roomDev.disconnectPeer(decoded.success.generation, decoded.success.peer);
      if (!result.ok) {
        const statusCode = result.reason === "stale generation" ? 410 : 409;
        return Response.json(
          { error: "disconnect_failed", reason: result.reason, generation: result.generation },
          { status: statusCode, headers: NO_STORE },
        );
      }
      return Response.json({ ...result, status: roomDev.status() }, { headers: NO_STORE });
    },
    "room-dev-routes",
  );

  yield* services.server.route(
    `${ROOM_DEV_ROUTE_BASE}/action`,
    async (request) => {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405, headers: NO_STORE });
      }
      const role = roomDev.authenticateRequest(request);
      if (role === null) {
        return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
      }
      const parsed = await readBoundedJsonBody(request);
      if (roomDev.authenticateRequest(request) !== role) return new Response(null, { status: 401 });
      if (!parsed.ok) return parsed.response;
      const decoded = Schema.decodeUnknownResult(RoomDevActionRequestSchema)(parsed.body, {
        onExcessProperty: "error",
      });
      if (Result.isFailure(decoded)) return invalidAction();
      const { generation, action, peer } = decoded.success;
      if (generation !== roomDev.generation) {
        return Response.json(
          { error: "stale_generation", generation: roomDev.generation },
          { status: 410, headers: NO_STORE },
        );
      }
      const auth = authorizeRoomDevAction(role, action);
      if (!auth.allowed) {
        return Response.json(
          { error: "action_refused", reason: auth.reason },
          { status: 403, headers: NO_STORE },
        );
      }
      if (action === "read") {
        return Response.json(roomDev.status(), { headers: NO_STORE });
      }
      if (action === "disconnect") {
        if (peer === undefined || decoded.success.round === undefined) return invalidAction();
        if (decoded.success.round !== roomDev.round) return staleRound();
        const result = roomDev.disconnectPeer(roomDev.generation, peer);
        return Response.json(
          { ...result, status: roomDev.status() },
          { status: result.ok ? 200 : 409, headers: NO_STORE },
        );
      }
      return Response.json(
        { error: "unsupported_action", reason: `Action "${action}" requires a target peer` },
        { status: 400, headers: NO_STORE },
      );
    },
    "room-dev-routes",
  );
});
