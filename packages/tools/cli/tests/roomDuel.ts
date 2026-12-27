import { join } from "node:path";

/** The same simulation and input layout run on the two game pages and on the authoritative host. */
export async function writeDuel(root: string) {
  await Bun.write(
    join(root, "tsconfig.json"),
    JSON.stringify({ extends: "./.takten/tsconfig.json" }),
  );
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(
    join(root, "src/duel.ts"),
    `
import { createApp } from "@takten/core";
import { defineRawResource } from "@takten/ecs";
import { actionsInput, netPlugin, NetSeats } from "@takten/net";
import { defineActions, button, inputPlugin, readInput, LiveInput } from "@takten/input";
import { scenesPlugin } from "@takten/scene/runtime";
import { savesPlugin } from "@takten/save";
const actors = defineRawResource("Duel", 16);
const actions = defineActions(
  { move: button({ keys: ["KeyD"], gamepadButtons: [0] }), fire: button({ keys: ["Space"] }) },
  { players: 2 },
);
export const inputs = [actions.resource, NetSeats];
export function state(app) {
  return Array.from(
    new Uint32Array(
      app.world.rawResource(actors).buffer,
      app.world.rawResource(actors).byteOffset,
      4,
    ),
  );
}
export function duel(platform, options = {}) {
  return createApp({
    ...options,
    seed: 1,
    stepRate: 30,
    maxEntities: 64,
    rollback: true,
    deterministic: true,
  })
    .use(savesPlugin())
    .use(scenesPlugin)
    .use(inputPlugin(actions, platform.input))
    .use(
      netPlugin({
        mode: "rollback",
        seats: 2,
        input: actionsInput(actions),
        version: "duel-1",
        checkpointEvery: 1,
      }),
    )
    .resource(actors)
    .startup((app) => app.get(LiveInput).assignDevices(0, "all"))
    .system("update", "duel.move", (app) => {
      const controls = [readInput(app, actions, 0), readInput(app, actions, 1)];
      const bytes = app.world.rawResource(actors);
      const values = new Uint32Array(bytes.buffer, bytes.byteOffset, 4);
      return () => {
        for (let i = 0; i < 2; i++) {
          if (controls[i].pressed("move")) values[2 * i]++;
          if (controls[i].justPressed("fire")) values[2 * i + 1]++;
        }
      };
    });
}
`,
  );
  await Bun.write(
    join(root, "src/main.ts"),
    `
import { Platform } from "@takten/platform";
import { joinGame, autoReconnect } from "@takten/net";
import { createPlatformSocketNetTransport } from "@takten/api-client/split";
import { Effect, Schedule } from "effect";
import { duel, state } from "./duel";
export { inputs } from "./duel";
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    const post = (path, token) =>
      Effect.gen(function* () {
        const response = yield* platform.httpSend({
          method: "POST",
          url: "/api/" + path,
          header: token ? { Authorization: "Bearer " + token } : {},
          data: JSON.stringify({ requestId: crypto.randomUUID() }),
        });
        if (response.statusCode !== 200) return yield* Effect.fail(new Error("admission failed"));
        return JSON.parse(response.data);
      });
    const builder = duel(platform, options);
    if (platform.name !== "web") return builder;
    builder.frame("duel.draw", (app) => {
      const canvas = platform.getCanvas();
      const { width, height, devicePixelRatio: scale } = platform.getViewport();
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const context = canvas.getContext("2d");
      context.scale(scale, scale);
      return () => {
        const values = state(app);
        context.fillStyle = "#172331";
        context.fillRect(0, 0, width, height);
        context.fillStyle = "#263b50";
        for (let x = 0; x < width; x += 40) context.fillRect(x, 0, 1, height);
        for (let y = 0; y < height; y += 40) context.fillRect(0, y, width, 1);
        for (let seat = 0; seat < 2; seat++) {
          const x = width * (0.25 + seat * 0.45) + (values[seat * 2] % 60);
          const y = height * (0.35 + seat * 0.25);
          context.fillStyle = seat === 0 ? "#59cdd9" : "#ffb573";
          context.beginPath();
          context.arc(x, y, 22, 0, Math.PI * 2);
          context.fill();
          context.font = "14px system-ui";
          context.textAlign = "center";
          context.fillText("Seat " + seat + "   ·   " + values[2 * seat + 1] + " shots", x, y + 52);
        }
      };
    });
    return builder.startup((app) =>
      app.forkEngine(
        Effect.scoped(
          Effect.gen(function* () {
            const session = yield* post("session");
            let incarnation;
            const connect = (path) =>
              Effect.gen(function* () {
                const ticket = yield* post(path, session.token);
                incarnation = ticket.roomIncarnation;
                const socket = yield* platform.connectSocket(ticket.wsUrl, {
                  protocols: ["ticket." + ticket.ticket, "takten.v1"],
                });
                return createPlatformSocketNetTransport(socket);
              });
            globalThis.samplePads = () => platform.input.getGamepads().length;
            const play = Effect.gen(function* () {
              const client = yield* joinGame(app, {
                clock: platform.clock,
                transport: yield* connect("matches"),
              });
              globalThis.duel = () => ({
                state: state(app),
                phase: client.status,
                seat: client.seat,
                step: client.finalStep,
              });
              globalThis.settleDuel = () => platform.roomPlaytest.settled(incarnation);
              globalThis.closeDuel = () => client.close();
              yield* autoReconnect(client, {
                connect: connect("rooms/duel/resume"),
                schedule: Schedule.max([Schedule.spaced("350 millis"),Schedule.recurs(5)]),
              });
            });
            const key = (code) => Effect.callback((resume, signal) => {
              const press = (event) => {
                if (event.code !== code || event.repeat) return;
                window.removeEventListener("keydown", press);
                resume(Effect.void);
              };
              window.addEventListener("keydown", press, { signal });
            });
            yield* Effect.scoped(play);
            for (;;) {
              yield* key("Enter");
              const result = yield* Effect.raceFirst(
                platform.roomPlaytest.nextRound(globalThis.duelPool ?? "duel"),
                Effect.as(key("Escape"), "withdrawn"),
              );
              globalThis.duelDecision = result;
              if (result === "ready") break;
            }
            yield* play;
          }),
        ).pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              throw new Error("Duel login failed");
            }),
          ),
        ),
      ),
    );
  });
`,
  );
  await Bun.write(
    join(root, "src/server/main.ts"),
    `
import { createBundledServer, createRoomManager } from "@takten/server";
import { createAccessTokenAuthority } from "@takten/server/auth";
import { Effect } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { duel, state } from "../duel";
const json = HttpServerResponse.jsonUnsafe;
const project = await Bun.file("takten.json").json();
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const auth = createAccessTokenAuthority({
        signingKeys: [{ kid: "guest", secret: crypto.randomUUID() }],
      });
      const rooms = yield* createRoomManager({
        maxPlayers: 2,
        ticketSecret: process.env.TICKET_SECRET,
        buildApp: ({ platform }) => duel(platform),
      });
      const create = (roomId) => rooms.createRoom({
        roomId,
        ownerId: "host",
        autoStartAtPlayers: 2,
        seed: 1,
      });
      const room = yield* create("duel");
      const rematch = yield* Effect.cached(create("rematch"));
      const players = new Map();
      let tickets = 0;
      let resumes = 0;
      const apiLayer = HttpRouter.use((router) =>
        Effect.gen(function* () {
          yield* router.add(
            "POST",
            "/api/session",
            Effect.sync(() =>
              json(
                auth.signAccessToken({
                  playerId: crypto.randomUUID(),
                  sessionId: crypto.randomUUID(),
                  provider: "guest",
                  issuedAtMs: Date.now(),
                  sessionEpoch: 1n,
                }),
              ),
            ),
          );
          for (const path of ["matches", "rooms/duel/resume"])
            yield* router.add(
              "POST",
              "/api/" + path,
              Effect.gen(function* () {
                const request = yield* HttpServerRequest.HttpServerRequest;
                const result = auth.verifyAccessToken(
                  request.headers.authorization?.slice(7),
                  Date.now(),
                );
                if (!result.ok) return json({}, { status: 401 });
                const playerId = result.principal.playerId;
                if (path !== "matches") {
                  if (!players.has(playerId)) return json({}, { status: 403 });
                  resumes++;
                }
                const current = players.get(playerId);
                const target = current && path === "matches" ? yield* rematch : current ?? room;
                const issued = yield* rooms.issueJoinTicket({ roomId: target.roomId, playerId });
                players.set(playerId, target);
                tickets++;
                return json({ ticket: issued.token, wsUrl: server.wsUrl(target.roomId), roomIncarnation: target.roomInstanceId });
              }).pipe(Effect.catch(() => Effect.succeed(json({}, { status: 409 })))),
            );
          yield* router.add(
            "GET",
            "/api/state",
            Effect.sync(() =>
              json({
                players: players.size,
                tickets,
                resumes,
                state: state(room.app),
                step: room.app.stepIndex,
              }),
            ),
          );
        }),
      );
      const { server: config } = project;
      const server = yield* createBundledServer({
        rooms,
        pairedDevelopment: true,
        apiLayer,
        port: 0,
        wsPathPrefix: config.wsPrefix,
      });
      process.send?.({ type: "takten:server-ready", url: server.url });
      yield* Effect.never;
    }),
  ),
);
`,
  );
}
