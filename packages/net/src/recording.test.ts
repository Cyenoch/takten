import { expect, test } from "bun:test";
import { recordingToBytes, type Recording } from "@takten/replay";

import { Party, type Machine } from "./testGame";

const BAD = { latency: 55, jitter: 35, loss: 0.1, reorder: 0.1, seed: 4 };

/** Replays in another process and expects the state after every step that `machine` ended up with. */
async function expectReplays({ hashes }: Machine<unknown>, recording: Recording) {
  const { firstStep, steps } = recording;
  const child = Bun.spawn(["bun", `${import.meta.dir}/testReplay.ts`], {
    stdin: recordingToBytes(recording),
    stdout: "pipe",
    stderr: "inherit",
  });
  expect(await new Response(child.stdout).json()).toEqual({
    firstStep,
    hashes: steps.map((_, i) => hashes.get(firstStep + i + 1)),
  });
}

test("what a client records after it joined, and again after it came back, replays in another process", async () => {
  const party = new Party(BAD);
  party.host();
  party.run(5);
  const client = party.join({ record: {} });
  party.run(4);
  // Seats that are taken and freed are input too.
  const guest = party.join();
  party.run(3);
  guest.session.close();
  party.run(3);
  const joined = client.recorder.recording();
  expect(joined.firstStep).toBeGreaterThan(200);
  expect(joined.steps.length).toBeGreaterThan(400);
  await expectReplays(client, joined);

  party.machines.splice(party.machines.indexOf(client), 1);
  party.run(8);
  party.machines.push(client);
  party.run(1);
  expect(client.session.status).toBe("lost");
  client.session.reconnect(party.network.join());
  party.run(5);
  const back = client.recorder.recording();
  expect(back.firstStep).toBeGreaterThan(joined.firstStep + joined.steps.length);
  expect(back.steps.length).toBeGreaterThan(200);
  await expectReplays(client, back);
  expect(client.recorder.ended()?.firstStep).toBe(joined.firstStep);
}, 60_000);

test("the last steps of a long session replay in another process, also if a correction went back past the first", async () => {
  const party = new Party(BAD);
  party.host();
  const client = party.join({ record: { keepSteps: 200 } });
  const ran: number[] = [];
  client.app.onAfterStep(() => ran.push(client.app.stepIndex));
  party.run(15);
  const recording = client.recorder.recording();
  const { firstStep } = recording;
  expect(firstStep).toBeGreaterThan(200);
  // The step before the first one ran more than once, so the state after it was replaced.
  expect(ran.filter((step) => step === firstStep).length).toBeGreaterThan(1);
  await expectReplays(client, recording);
}, 60_000);
