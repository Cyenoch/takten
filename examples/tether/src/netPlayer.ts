/**
 * One machine of the network test: `bun netPlayer.ts <relay url> <seat> <speed> [room code]`. It plays a match and a
 * rematch over a bad connection and prints its room as `{"room"}` and what it computed as `{"result"}`. The client is
 * offline for a moment during the first fight.
 */
import { startLoop } from "@takten/core";
import type { HeadlessSocketPeer } from "@takten/platform/headless";

import { Match, Phase } from "./components";
import { Lobby } from "./lobby";
import { createBot, matchOf, openGame } from "./game.test-support";

const [relayUrl = "", seatText = "0", speedText = "1", room] = Bun.argv.slice(2);
const [seat, speed] = [Number(seatText), Number(speedText)];
const print = (message: object) => console.log(JSON.stringify(message));

const { app, platform, press } = await openGame({
  relayUrl,
  network: {
    // Timers run in real time, and the game faster.
    clock: performance,
    latency: 45 / speed,
    jitter: 25 / speed,
    loss: 0.05,
    lossy: true,
    seed: seat + 1,
  },
});
const lobby = app.get(Lobby);

/** The headless platform has no network of its own, only the far ends of its sockets. */
const sockets = new Map<HeadlessSocketPeer, WebSocket>();
function pumpSockets(): void {
  for (const peer of platform.sockets) {
    let socket = sockets.get(peer);
    if (!socket) {
      socket = new WebSocket(peer.url);
      socket.binaryType = "arraybuffer";
      socket.onopen = () => peer.accept();
      socket.onmessage = ({ data }) => peer.send(new Uint8Array(data as ArrayBuffer));
      socket.onclose = ({ code, reason }) => {
        if (!peer.closedBy) peer.close(code, reason);
      };
      sockets.set(peer, socket);
    }
    if (socket.readyState === WebSocket.OPEN) {
      for (const data of peer.received.splice(0)) socket.send(data as Uint8Array<ArrayBuffer>);
      if (peer.closedBy) socket.close();
    }
  }
}

/** What each step computed the last time it ran. */
const steps = new Map<number, { hash: number; phase: number; score: number[] }>();
app.onAfterStep(() => {
  const { phase, score } = matchOf(app);
  steps.set(app.stepIndex, { hash: app.world.stateHash(), phase, score });
});

if (room === undefined) lobby.create();
else lobby.join(room);

const seats: number[] = [];
let desyncs = 0;
let attachedSession: typeof lobby.session;
const attachSessionEvents = () => {
  const current = lobby.session;
  if (!current || current === attachedSession) return;
  attachedSession = current;
  current.onEvent((event) => {
    if (event.type === "start") seats.push(event.seat);
    if (event.type === "desync") desyncs++;
    if (event.type !== "lost") return;
    // The host goes on without this machine's last input, and some of these steps rest on guesses about the host's.
    for (const step of steps.keys()) {
      if (step > (lobby.session?.finalStep ?? 0)) steps.delete(step);
    }
  });
};
attachSessionEvents();

const bot = createBot(app, press, { seat, side: 0, seed: 120 + seat });
let announced = false;
let cut = false;
let fightFrom: number | undefined;
let interruptedAt: number[] | undefined;
let resumedAt: number[] | undefined;
let matchScore: number[] | undefined;
let rollbacks = 0;
let last = performance.now();
startLoop(app, platform.clock);

const loop = setInterval(() => {
  const now = performance.now();
  attachSessionEvents();
  pumpSockets();
  platform.clock.advance((now - last) * speed);
  last = now;
  if (lobby.page() === "menu") throw new Error(`back in the menu: ${lobby.problem()}`);
  if (!announced && lobby.room() !== "") {
    announced = true;
    print({ room: lobby.room() });
  }
  const { phase, score, over } = matchOf(app);
  rollbacks = Math.max(rollbacks, lobby.session?.stats.rollbacks ?? 0);
  if (phase === Phase.Fight) {
    bot();
    if (interruptedAt) resumedAt ??= score;
    fightFrom ??= app.stepIndex;
    if (room !== undefined && !cut && app.stepIndex > fightFrom + 120) {
      cut = true;
      lobby.cutConnection();
    }
  }
  const { interrupted } = app.world.resource(Match);
  if (phase === Phase.Waiting && interrupted === Phase.Fight) interruptedAt ??= score;
  // The end of the match can be a wrong guess, after which the fight goes on.
  const settled = lobby.session?.finalStep ?? 0;
  const final = steps.get(settled);
  if (final?.phase === Phase.MatchOver) matchScore ??= final.score;
  if (over) {
    // The button for a rematch has the focus.
    press("Enter", true);
    press("Enter", false);
  }
  // Done once the beginning of the rematch can no longer change.
  if (!matchScore || final?.phase !== Phase.Countdown) return;
  clearInterval(loop);
  const hashes = [...steps].flatMap(([step, { hash }]) => (step <= settled ? [[step, hash]] : []));
  const rematch = { round: matchOf(app).round, score: matchOf(app).score };
  print({
    result: {
      hashes,
      seats,
      desyncs,
      rollbacks,
      interruptedAt,
      resumedAt,
      matchScore,
      rematch,
    },
  });
  // The other machine still needs our input: the parent ends us.
  setInterval(() => {
    pumpSockets();
    platform.clock.advance(16);
  }, 16 / speed);
}, 16 / speed);
