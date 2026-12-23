import { expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { recordingFromBytes } from "@takten/replay";
import { Effect } from "effect";
import { serveMcpEffect } from "../src/mcp/server";
import { projectTools, type ProjectTools } from "../src/mcp/tools";
import { cliIn, connectAgent, openTestTools } from "./testbed";

const tool = "navigation3d.inspect";
const upper = { point: [8, 4, 0], horizontal: 0.4, vertical: 0.2 };
const lower = { point: [1.5, 0.7, 0], horizontal: 0.3, vertical: 0.2 };
const route = { kind: "route", from: upper, to: lower, partial: true };

async function harbor() {
  const root = await mkdtemp(join(tmpdir(), "takten-nav-inspection-"));
  const project = join(root, "physics3d");
  for (const file of ["assets", "collision", "scenes", "src", "takten.json"])
    await cp(join(import.meta.dir, "../../../../examples/physics3d", file), join(project, file), {
      recursive: true,
    });
  return {
    project,
    ...cliIn(() => root),
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
}

test("CLI and MCP bind a partial path to its baked floors, revision and recording", async () => {
  await using fixture = await harbor();
  const { project, succeed } = fixture;
  const args = ["query", tool, project, "--limit", "1", "--query", JSON.stringify(route), "--json"];
  const file = "harbor.replay";
  const path = join(project, file);
  await succeed("run", project, "--steps", "3", "--record", path);
  const first = JSON.parse(await succeed(...args)).result;
  expect(first).toMatchObject({
    source: "document",
    map: "patrol",
    scene: "scenes/harbor.scene",
    status: "partial",
    from: { status: "located" },
    to: { status: "located" },
    profile: { radius: 0.12 },
    rows: [{ kind: "polygon" }],
  });
  expect(first.from.floor).not.toBe(first.to.floor);
  expect(first.reachable[1]).toBeCloseTo(first.from.point[1]);
  expect(first.nextCursor).toBeString();
  const { client, json, call } = await connectAgent(project);
  try {
    const request = { query: route, limit: 1 };
    expect(await json(tool, request)).toEqual(first);
    expect((await call(tool, { query: { ...route, budget: 4097 } })).failed).toBeTrue();
    expect((await call(tool, { limit: 101 })).failed).toBeTrue();
    const next = { ...request, cursor: first.nextCursor };
    const second = await json(tool, next);
    expect(second.rows).not.toEqual(first.rows);
    expect((await call(tool, { ...next, query: { ...route, partial: false } })).failed).toBeTrue();
    expect((await json(tool, { query: { ...route, partial: false } })).status).toBe("unreachable");
    const located = await json(tool, { query: { kind: "locate", endpoint: upper } });
    expect(located.rows).toEqual([first.from]);
    expect((await call(tool, { query: { kind: "agents" } })).failed).toBeTrue();
    const map = await json(tool);
    const floor = { kind: "map", floor: first.from.floor, map: "patrol" };
    const deck = await json(tool, { query: floor, limit: 1 });
    const more = await json(tool, { query: floor, limit: 1, cursor: deck.nextCursor });
    expect([...deck.rows, ...more.rows]).toEqual(
      map.rows.filter((row: { floor: number }) => row.floor === floor.floor).slice(0, 2),
    );
    expect(map.rows).toContainEqual(
      expect.objectContaining({ kind: "link", name: "lift", open: true }),
    );
    const simulation = await json(tool, { step: 3 });
    expect(simulation).toMatchObject({
      source: "simulation",
      step: 3,
      digest: map.digest,
      revision: map.revision,
    });
    expect(simulation.rows).toContainEqual(
      expect.objectContaining({ kind: "link", name: "lift", open: false }),
    );
    expect((await call(tool, { ...next, step: 3 })).failed).toBeTrue();
    const recorded = JSON.parse(await succeed(...args, "--recording", path, "--step", "2")).result;
    expect(recorded).toMatchObject({
      source: "recording",
      step: 2,
      digest: first.digest,
      rows: first.rows,
      hash: recordingFromBytes(await Bun.file(path).bytes()).steps[1]!.hash,
    });
    expect(await json(tool, { ...request, recording: file, step: 2 })).toEqual(recorded);
    const { handle } = await json("replay_open", { file });
    const query = { op: tool, ...request, step: 2, cursor: recorded.nextCursor };
    expect((await json("replay_query", { handle, query })).rows).toEqual(second.rows);
    expect(
      (await call("replay_query", { handle, query: { ...query, step: 3 } })).failed,
    ).toBeTrue();
    await json("replay_close", { handle });
    const source = join(project, "src/authoring.ts");
    await Bun.write(
      source,
      (await Bun.file(source).text()) + "\nnavigation3D[0]!.profile.radius = 0.13;\n",
    );
    expect((await call(tool, next)).text).toContain("cursor");
    const changed = await json(tool, request);
    expect(changed.revision).not.toBe(first.revision);
    expect(changed.digest).not.toBe(first.digest);
  } finally {
    await client.close();
  }
}, 60000);

// Two transports share one project's run registry. Separate CLI processes own different runs.
async function connect(tools: ProjectTools) {
  const [transport, server] = InMemoryTransport.createLinkedPair();
  const encoder = new TextEncoder();
  let end!: () => void;
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      server.onmessage = (message) =>
        controller.enqueue(encoder.encode(JSON.stringify(message) + "\n"));
      end = () => controller.close();
    },
  });
  const done = Effect.runPromiseExit(
    serveMcpEffect(tools.tools, tools.list, input, (line) => {
      void server.send(JSON.parse(line));
    }),
  );
  const client = new Client({ name: "navigation-test", version: "1.0.0" });
  await server.start();
  await client.connect(transport);
  return {
    async json(name: string, args: Record<string, unknown> = {}) {
      const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
      const content = result.content[0];
      if (content?.type !== "text") throw new Error("Missing text for " + name);
      if (result.isError) throw new Error(content.text);
      return result.structuredContent ? JSON.parse(content.text) : content.text;
    },
    async [Symbol.asyncDispose]() {
      end();
      await done;
      await client.close();
    },
  };
}

test("two MCP clients observe the same deferred sight and leave the paused patrol intact", async () => {
  await using fixture = await harbor();
  // Force simultaneous sight requests to span steps even when the first ray succeeds.
  const setup = join(fixture.project, "src/setup.ts");
  await Bun.write(setup, (await Bun.file(setup).text()).replace(/rays:\s*8/, "rays: 1"));
  const session = await openTestTools(fixture.project);
  const tools = await Effect.runPromise(projectTools(session.host));
  try {
    await using a = await connect(tools);
    await using b = await connect(tools);
    const { run, revision } = await a.json("run_start");
    const launch = { frames: 1, keys: { KeyP: true } };
    const move = { frames: 5, keys: { KeyP: false } };
    await a.json("run_frames", { run, ...launch });
    const paused = await a.json("run_frames", { run, ...move });
    const request = { run, query: { kind: "agents" }, limit: 1 };
    const first = await a.json(tool, request);
    expect(first).toMatchObject({
      source: "live",
      revision,
      step: paused.step,
      hash: parseInt(paused.hash, 16),
      total: 32,
      perception: { limits: { rays: 1 } },
      limits: { expansions: 32 },
    });
    const page = { ...request, cursor: first.nextCursor };
    expect((await b.json(tool, page)).rows).not.toEqual(first.rows);
    const all = await b.json(tool, { run, query: { kind: "senses" } });
    expect(all.rows).toContainEqual(
      expect.objectContaining({ senses: expect.objectContaining({ evidence: "noise" }) }),
    );
    const pending = all.rows.find((row: { senses: { pending: boolean } }) => row.senses.pending);
    expect(pending.senses.deferred).toBe("rays");
    const focus = { run, query: { kind: "agents", lifetime: pending.lifetime } };
    const [left, right] = await Promise.all([a.json(tool, focus), b.json(tool, focus)]);
    expect(left).toEqual(right);
    expect(left.rows[0].senses).toEqual(pending.senses);
    expect(left.rows[0].senses.sampled).toBeNumber();
    expect(["none", "sight", "noise"]).toContain(left.rows[0].senses.evidence);
    const path = await b.json(tool, { run, query: route });
    expect(path.hash).toBe(first.hash);
    expect(path.status).toBe("partial");
    expect(await a.json(tool, request)).toEqual(first);
    const resumed = await a.json("run_frames", { run, frames: 8 });
    await b.json("run_back", { run, step: paused.step });
    await expect(a.json(tool, page)).rejects.toThrow(/cursor/);
    await a.json("run_close", { run });
    const { run: control } = await b.json("run_start");
    await b.json("run_frames", { run: control, ...launch });
    expect((await b.json("run_frames", { run: control, ...move })).hash).toBe(paused.hash);
    expect((await b.json("run_frames", { run: control, frames: 8 })).hash).toBe(resumed.hash);
    await b.json("run_close", { run: control });
  } finally {
    await Effect.runPromise(tools.close());
    await session.dispose();
  }
}, 60000);
