import { expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordingFromBytes } from "@takten/replay";
import { cliIn, connectAgent } from "./testbed";

test("motion layers agree across CLI, a pinned MCP run and recorded simulation steps", async () => {
  const temp = await mkdtemp(join(tmpdir(), "takten-active-layers-"));
  const project = join(temp, "spatial");
  const { succeed } = cliIn(() => temp);
  const tool = "motion.inspect";
  const owl = { topic: "layers", model: "owl.voxel" };
  const request = join(temp, "layers.json");
  const recording = "owl.replay";
  try {
    for (const file of ["assets", "motions", "scenes", "src", "licenses", "takten.json"])
      await cp(join(import.meta.dir, "../../../../examples/spatial", file), join(project, file), {
        recursive: true,
      });
    await Bun.write(request, JSON.stringify({ ...owl, step: 3 }));
    const simulation = JSON.parse(
      await succeed("motion", "inspect", request, project, "--json"),
    ).result;
    expect(simulation).toMatchObject({
      stage: "active",
      playback: "simulation",
      step: 3,
      source: "disk",
      items: [
        {
          component: "AnimationStateMachine",
          machine: "owl.machine.json",
          state: "watch",
          source: "owl.voxel",
          gameClip: "watch.clip.json",
          clip: "Watch",
          weight: 1,
          world: "game",
        },
      ],
    });
    expect(simulation.items[0].time).toBeCloseTo(2 / 60);
    const path = join(project, recording);
    await succeed("run", project, "--steps", "4", "--record", path);
    const recordedHash = recordingFromBytes(await Bun.file(path).bytes()).steps[2]!.hash;
    const { client, json, call } = await connectAgent(project);
    try {
      expect((await json(tool, owl)).stage).toBe("authored");
      const playback = await json(tool, { ...owl, recording, step: 3 });
      expect(playback).toMatchObject({
        stage: "active",
        playback: "recording",
        step: 3,
        hash: recordedHash,
        coverage: { worlds: ["game"] },
        observed: { through: 3 },
      });
      expect(playback.items).toEqual(simulation.items);
      const { handle } = await json("replay_open", { file: recording });
      const replayed = await json("replay_query", {
        handle,
        query: { op: "motion.layers", step: 3, query: { model: owl.model } },
      });
      expect(replayed.rows).toEqual(playback.items);
      expect(replayed.hash).toBe(recordedHash);
      await json("replay_close", { handle });
      const { run } = await json("run_start");
      const current = await json("run_frames", { run, frames: 3 });
      const live = await json(tool, { ...owl, run });
      expect(live).toMatchObject({
        stage: "active",
        playback: "live",
        step: 3,
        hash: parseInt(current.hash, 16),
      });
      expect(live.items).toEqual(simulation.items);
      expect((await call(tool, { ...owl, run, model: "missing.voxel" })).text).toContain(
        "Unknown model",
      );
      const fox = { topic: "layers", model: "Fox.glb", run, limit: 1 };
      const first = await json(tool, fox);
      expect(first.items[0]).toMatchObject({
        world: "presentation",
        component: "ModelAnimation3D",
        field: "clip",
        clip: "Survey",
        weight: 1,
      });
      expect(first.complete).toBeFalse();
      const next = { ...fox, cursor: first.nextCursor };
      const second = await json(tool, next);
      expect(second.hash).toBe(live.hash);
      expect(second.items[0].lifetime).not.toBe(first.items[0].lifetime);
      const filter = { ...fox, layer: second.items[0].id, fields: ["weight", "time"] };
      expect((await json(tool, filter)).items).toEqual([
        { id: filter.layer, weight: 1, time: second.items[0].time },
      ]);
      for (const change of [
        { step: 1 },
        { expectedRevision: "stale" },
        { recording },
        { model: owl.model },
        { clip: "Survey" },
      ])
        expect((await call(tool, { ...next, ...change })).failed).toBeTrue();
      await json("run_back", { run, step: 1 });
      await json("run_frames", { run, frames: 2 });
      expect((await call(tool, next)).failed).toBeTrue();
      expect((await json(tool, { ...owl, run })).items).toEqual(live.items);
      await json("run_frames", { run, frames: 2, keys: { Digit1: true } });
      const fade = await json(tool, { ...owl, run });
      expect(fade.items.map((item: { state: string }) => item.state)).toEqual(["watch", "flutter"]);
      expect(fade.items[0].weight + fade.items[1].weight).toBeCloseTo(1);
      expect(fade.items[1].transition).toBe("chase");
      const blend = await json(tool, { ...fox, ids: [first.items[0].entity], limit: 2 });
      expect(blend.items).toMatchObject([
        { field: "clip", clip: "Survey" },
        { field: "clip2", clip: "Run" },
      ]);
      expect(blend.items[0].weight + blend.items[1].weight).toBeCloseTo(1);
      expect(blend.items[1].time).toBeGreaterThan(0.22);
      await Bun.write(join(project, "takten.json"), "{");
      expect(await json(tool, { ...owl, run, source: "disk" })).toEqual(fade);
      await call("run_close", { run });
    } finally {
      await client.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60_000);
