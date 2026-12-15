/** Replays the recording on stdin in a game of its own and prints the hash after every step. */
import { recordingFromBytes, ReplayPlayer } from "@takten/replay";

import { buildGame } from "./testGame";

const { app, recording: options } = buildGame();
const recording = recordingFromBytes(await Bun.stdin.bytes());
const player = new ReplayPlayer(app, recording, { ...options, inputHooks: [] });
const hashes: number[] = [];
while (player.step()) hashes.push(app.world.stateHash());
await Bun.write(Bun.stdout, JSON.stringify({ firstStep: recording.firstStep, hashes }));
