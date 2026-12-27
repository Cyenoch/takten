import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesToBase64, recordingFromBytes, recordingToJson } from "@takten/replay";
import { buildReproduction, MAX_REPRO_BYTES } from "@takten/report";
import { loadAuthoring } from "@takten/build";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Effect, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { replayTools } from "../src/mcp/replayTools";
import { cliIn, connectAgent, openTestTools, SCENE } from "./testbed";

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-inspection-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));
const { engine, succeed, newProject } = cliIn(() => temp);

const file = "case.takten-repro";
const selection = { entity: "player", fields: ["Transform2D.x"] };
async function fixture(
  name: string,
  steps = 40,
  customize?: (main: string, project: string) => Promise<string>,
) {
  const project = await newProject(name);
  const main = join(project, "src/main.ts");
  const template = (await Bun.file(main).text()).replace("move.x * SPEED * dt", "1");
  const source = customize ? await customize(template, project) : template;
  await Bun.write(main, source);
  const path = join(temp, name + ".replay");
  await succeed("run", project, "--steps", String(steps), "--record", path);
  const recording = recordingFromBytes(await Bun.file(path).bytes());
  const bundle = buildReproduction(recording, {
    sceneFile: SCENE,
    launch: { kind: "layout", file: SCENE, intent: "project" },
    selection: "original",
    currentStep: Math.min(7, steps),
    initialScenePatch: { entityOps: [], fieldEdits: [] },
    stepOverrides: [],
    sandbox: { changes: [], observations: [] },
    evidence: { phase: "step", gaps: [] },
    environment: {
      engineVersion: "takten-0.1",
      runEnv: { mode: "sandbox", rpcBackend: "schema-mock" },
      multiplayerMode: "solo",
      platformTarget: "web-editor",
    },
    diagnostics: { fault: null, recentLogs: [], recentNetworkCalls: [], truncated: false },
  });
  const artifact = join(project, file);
  await Bun.write(artifact, JSON.stringify(bundle));
  return { project, main, source, artifact, bundle, recording };
}

async function queryCli(project: string, query: object) {
  const { code, stdout } = await engine(
    "replay-inspect",
    join(project, file),
    project,
    "--query",
    JSON.stringify(query),
    "--json",
  );
  return { code, ...JSON.parse(stdout) };
}

test("a candidate can fix fault 37 with an intentional difference at 32, using captured input through 40", async () => {
  const { project, main, source, artifact, recording, bundle } = await fixture("candidate");
  const broken = source.replace(
    "const move =",
    'if(app.stepIndex === 36) throw new Error("player stuck"); const move =',
  );
  await Bun.write(main, broken);
  const prefixFile = join(temp, "fault-prefix.replay");
  await succeed("run", project, "--steps", "36", "--record", prefixFile);
  const prefix = recordingFromBytes(await Bun.file(prefixFile).bytes());
  const fault = { step: 37, restoredStep: 36, message: "player stuck" };
  const baseline = buildReproduction(
    { ...prefix, steps: [...prefix.steps, ...recording.steps.slice(36)] },
    {
      ...bundle,
      currentStep: 36,
      diagnostics: { ...bundle.diagnostics, fault },
      evidence: {
        phase: "step",
        gaps: [],
        failingInput: bytesToBase64(recording.steps[36]!.input),
      },
    },
  );
  const original = JSON.stringify(baseline);
  await Bun.write(artifact, original);
  const exact = { op: "verify", mode: "exact" };
  const reproduced = await queryCli(project, exact);
  expect(reproduced).toMatchObject({
    code: 0,
    ok: true,
    result: { mode: "exact", verdict: "reproduced-fault", step: 37 },
  });
  await Bun.write(
    main,
    source.replace("transform.x += 1", "transform.x += app.stepIndex === 31 ? 2 : 1"),
  );
  const query = {
    op: "verify",
    mode: "candidate",
    assertion: { step: 40, entity: "player", field: "Transform2D.x", equals: 41 },
  };
  const fixed = await queryCli(project, query);
  expect(fixed).toMatchObject({
    code: 0,
    ok: true,
    result: {
      mode: "candidate",
      passed: true,
      baseline: { fault },
      firstDifference: { from: 32, through: 32 },
      observed: { from: 0, through: 40 },
      assertion: { step: 40, actual: 41, equals: 41, passed: true },
    },
  });
  expect(fixed.result.build.codeHash).not.toBe(fixed.result.baseline.codeHash);
  const agent = await connectAgent(project);
  try {
    const { handle } = await agent.json("replay_open", { file });
    expect(await agent.json("replay_query", { handle, query })).toEqual(fixed.result);
    for (const operation of [
      exact,
      { ...query, assertion: { ...query.assertion, equals: 400 } },
      { ...query, assertion: { ...query.assertion, step: 41 } },
      { ...query, assertion: { ...query.assertion, field: "Transform2D.missing" } },
    ]) {
      const attempted = await queryCli(project, operation);
      expect(attempted).toMatchObject({
        code: 1,
        ok: false,
        result: { passed: false, baseline: { fault } },
      });
      const response = await agent.json("replay_query", { handle, query: operation });
      expect(response).toEqual(attempted.result);
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(128 * 1024);
      expect(await Bun.file(artifact).text()).toEqual(original);
    }
    expect(
      (await agent.call("replay_query", { handle, query: { op: "verify", mode: "candidate" } }))
        .failed,
    ).toBe(true);
    await agent.json("replay_close", { handle });
    await Bun.write(main, source.replace("maxEntities: 1024", "maxEntities: 1025"));
    expect(await queryCli(project, query)).toMatchObject({
      code: 1,
      result: { passed: false, verdict: "incompatible", field: "layoutHash" },
    });
    expect(await Bun.file(artifact).text()).toEqual(original);
    await Bun.write(main, source);
    await Bun.write(
      artifact,
      JSON.stringify({
        ...baseline,
        evidence: { ...baseline.evidence, gaps: [{ step: 10, reason: "absent sample" }] },
      }),
    );
    expect(await queryCli(project, query)).toMatchObject({
      code: 1,
      result: { passed: false, verdict: "incomplete", summary: expect.stringContaining("10") },
    });
  } finally {
    await agent.client.close();
  }
}, 90000);

test("CLI and MCP select the same recorded field and release only the inspection", async () => {
  const { project } = await fixture("read");
  const query = { op: "seek", step: 12, ...selection };
  const cli = await queryCli(project, query);
  expect(cli).toMatchObject({
    code: 0,
    ok: true,
    result: {
      cursor: 12,
      recordedCursor: 7,
      state: { values: { "Transform2D.x": 12 }, source: { file: SCENE, entity: "player" } },
    },
  });
  const { client, json, call } = await connectAgent(project);
  try {
    const opened = await json("replay_open", { file });
    const { handle } = opened;
    expect(opened).toMatchObject({ cursor: 0, retained: { from: 0, through: 40 } });
    expect(await json("replay_query", { handle, query })).toEqual(cli.result);
    expect((await call("run_frames", { run: handle })).failed).toBe(true);
    for (let i = 0; i < 2; i++)
      expect(await json("replay_close", { handle })).toEqual({ closed: true });
    expect((await call("replay_query", { handle, query })).failed).toBe(true);
  } finally {
    await client.close();
  }
}, 60000);

test("sensitive component and field names deny all value projections", async () => {
  const { project } = await fixture(
    "sensitive",
    2,
    async (text) =>
      `import { defineComponent, u32 } from "@takten/ecs";
     import { sceneEntity } from "@takten/scene/runtime";
     const Cookie = defineComponent("Cookie", { value: u32(12345678) });
     const Profile = defineComponent("Profile", { apiKey: u32(87654321), level: u32(7) });
    ` +
      text
        .replace("b.component(Player)", "b.component(Cookie).component(Profile).component(Player)")
        .replace(
          "const move =",
          `if (app.stepIndex === 0) {
          const player = sceneEntity(app.world, "player");
          app.world.add(player, Cookie);
          app.world.add(player, Profile);
        }
        const move =`,
        ),
  );
  const { client, json } = await connectAgent(project);
  try {
    const { handle } = await json("replay_open", { file });
    const read = (query: object) => json("replay_query", { handle, query });
    const entity = "player";
    expect(await read({ op: "seek", step: 1, entity, fields: ["Profile.level"] })).toMatchObject({
      passed: true,
      state: { values: { "Profile.level": 7 } },
    });
    for (const field of ["Cookie.value", "Profile.apiKey"]) {
      const fields = [field];
      for (const query of [
        { op: "seek", step: 1, entity, fields },
        { op: "history", from: 0, to: 2, entity, fields },
        { op: "compare", from: 0, to: 2, entity, fields },
        { op: "verify", mode: "candidate", assertion: { step: 1, entity, field, equals: 0 } },
      ]) {
        const result = await read(query);
        expect(result).toMatchObject({
          passed: false,
          summary: expect.stringContaining("non-sensitive"),
        });
        expect(JSON.stringify(result)).not.toMatch(/:(?:12345678|87654321)\b/);
      }
    }
  } finally {
    await client.close();
  }
}, 60000);

test("recorded and derived scene events, an override, service call and fault retain their navigation boundaries", async () => {
  const { project, artifact, recording, bundle } = await fixture(
    "events",
    5,
    async (text, root) => {
      await Bun.write(join(root, "scenes/next.scene"), await Bun.file(join(root, SCENE)).text());
      return (
        'import {SceneInput,requestScene} from "@takten/scene/runtime";\n' +
        text
          .replace("[actions.resource]", "[actions.resource,SceneInput]")
          .replace(
            "const move =",
            'if(app.stepIndex === 0) requestScene(app.world,"scenes/next.scene"); const move =',
          )
      );
    },
  );
  const query = { op: "events", from: 1, to: 6, kinds: ["transition", "edit", "service", "fault"] };
  const derived = await queryCli(project, { ...query, to: 5 });
  expect(derived.result.rows).toMatchObject([
    { step: 2, target: 2, kind: "transition", evidence: "derived", file: "scenes/next.scene" },
  ]);
  const fault = { step: 6, restoredStep: 5, message: "bad position" };
  const eventBundle = {
    ...bundle,
    selection: "attempt",
    stepOverrides: [
      {
        step: 3,
        entity: "player",
        file: "scenes/next.scene",
        component: "Transform2D",
        field: "y",
        value: 5,
      },
    ],
    evidence: {
      phase: "boundary",
      hashes: [recording.initialHash, ...recording.steps.map((s) => s.hash)],
      gaps: [],
      transitions: [{ step: 2, file: "scenes/next.scene" }],
      failingInput: bytesToBase64(recording.steps[4]!.input),
    },
    diagnostics: {
      ...bundle.diagnostics,
      fault,
      recentNetworkCalls: [
        {
          stepIndex: 3,
          seq: 1,
          channel: "HttpApi",
          timelineEpoch: 1,
          tag: "GET /coins",
          ok: true,
          dryRun: true,
          durationMs: 2,
          payload: "private",
        },
      ],
    },
  };
  await Bun.write(artifact, JSON.stringify(eventBundle));
  const { code, result } = await queryCli(project, query);
  expect(code).toBe(0);
  expect(result.cursor).toBe(5);
  expect(result.coverage).toMatchObject({
    transition: "recorded",
    edit: "recorded",
    fault: "recorded",
    service: "partial",
  });
  expect(result.rows).toMatchObject([
    { step: 2, kind: "transition", evidence: "recorded" },
    { step: 3, kind: "edit", file: "scenes/next.scene", entity: "player" },
    { step: 3, kind: "service", label: "GET /coins" },
    { step: 6, kind: "fault", target: 5 },
  ]);
  expect(JSON.stringify(result)).not.toContain("private");
  const sandbox = {
    changes: [],
    observations: [{ step: 3, method: "GET", path: "/coins", statusCode: 200, data: "5" }],
  };
  await Bun.write(artifact, JSON.stringify({ ...eventBundle, sandbox }));
  expect((await queryCli(project, query)).result.coverage.service).toBe("recorded");
  const call = eventBundle.diagnostics.recentNetworkCalls[0]!;
  await Bun.write(
    artifact,
    JSON.stringify({
      ...eventBundle,
      sandbox,
      diagnostics: { ...eventBundle.diagnostics, recentNetworkCalls: [call, { ...call, seq: 2 }] },
    }),
  );
  expect((await queryCli(project, query)).result.coverage.service).toBe("partial");
}, 60000);

test("legacy diagnostics and omitted service observations only provide partial coverage", async () => {
  const { project, artifact, bundle } = await fixture("services", 2);
  const query = { op: "events", from: 0, to: 2, kinds: ["service"] };
  const coverage = async (changes: object) => {
    await Bun.write(artifact, JSON.stringify({ ...bundle, ...changes }));
    return (await queryCli(project, query)).result.coverage.service;
  };
  expect(await coverage({ formatVersion: 1 })).toBe("partial");
  expect(
    await coverage({
      evidence: {
        ...bundle.evidence,
        gaps: [{ step: 1, reason: "protected service observation omitted" }],
      },
    }),
  ).toBe("partial");
}, 60000);

test("recycled slots need a qualifying step and keep distinct entity histories", async () => {
  const { project } = await fixture(
    "lifetimes",
    9,
    async (text) =>
      'import {sceneEntity} from "@takten/scene/runtime";\n' +
      text.replace(
        "const move =",
        `
      if (app.stepIndex === 3) app.world.destroyImmediate(sceneEntity(app.world,"player"));
      if (app.stepIndex === 5) app.world.add(app.world.spawn(),Transform2D,{x:77});
      const move =`,
      ),
  );
  const agent = await connectAgent(project);
  try {
    const { handle } = await agent.json("replay_open", { file });
    const query = (op: object) => agent.json("replay_query", { handle, query: op });
    const { state } = await query({ op: "seek", step: 1, ...selection });
    const history = { op: "history", from: 0, to: 9, fields: selection.fields };
    const { slot } = state;
    const ambiguous = await query({ ...history, entity: { slot } });
    expect(ambiguous).toMatchObject({
      passed: false,
      summary: expect.stringContaining("qualifying step"),
    });
    const first = await query({ ...history, entity: { slot, at: 1 } });
    expect(first.rows[0]).toMatchObject({ source: { file: SCENE, entity: "player" } });
    expect(first.rows.at(-1)).toMatchObject({
      kind: "destroyed",
      step: 4,
      lifetime: state.lifetime,
    });
    const second = await query({ ...history, entity: { slot, at: 8 } });
    expect(second.rows).toMatchObject([
      { kind: "created", step: 6, values: { "Transform2D.x": 77 } },
    ]);
    expect(second.rows[0].lifetime).not.toBe(state.lifetime);
    expect(second.rows[0].source).toBeUndefined();
    expect((await query({ ...history, entity: { lifetime: state.lifetime } })).rows).toEqual(
      first.rows,
    );
  } finally {
    await agent.client.close();
  }
}, 60000);

test("a passing endpoint preserves transient and sparse mismatch evidence", async () => {
  const { project, recording, source, main } = await fixture("differences");
  const agent = await connectAgent(project);
  try {
    const start = async () => (await agent.json("replay_open", { file })).handle;
    const original = await start();
    const reference = [];
    for (const step of [10, 11, 12, 13, 14, 20]) {
      const result = await agent.json("replay_query", {
        handle: original,
        query: { op: "seek", step, ...selection },
      });
      expect(result.hash).toEqual(recording.steps[step - 1]!.hash);
      const { hash, lifetime, values } = result.state;
      reference.push({ step, hash, lifetime, values });
    }
    await Bun.write(
      main,
      source.replace(
        "transform.x += 1",
        "transform.x += app.stepIndex===11 ? 2 : app.stepIndex===12 ? 0 : app.stepIndex===19 ? 2 : 1",
      ),
    );
    const handle = await start();
    const compare = { op: "compare", from: 10, to: 14, ...selection };
    const result = await agent.json("replay_query", {
      handle,
      query: { ...compare, reference: reference.slice(0, 5) },
    });
    expect(result.after.hash).toEqual(reference[4]!.hash);
    expect(result.firstDifference).toMatchObject({
      from: 12,
      through: 12,
      field: { name: "Transform2D.x", expected: 12, actual: 13 },
    });
    const sparse = await agent.json("replay_query", {
      handle,
      query: {
        ...compare,
        to: 20,
        reference: [10, 20].map((step) => ({ step, hash: recording.steps[step - 1]!.hash })),
      },
    });
    expect(sparse.firstDifference).toMatchObject({ from: 11, through: 20, field: null });
  } finally {
    await agent.client.close();
  }
}, 90000);

test("a later simulation error cannot pass a query after an earlier difference or evidence gap", async () => {
  const { project, main, source, artifact, bundle } = await fixture("interrupted", 5);
  await Bun.write(
    main,
    source
      .replace("transform.x += 1", "transform.x += 2")
      .replace("const move =", 'if (app.stepIndex === 2) throw new Error("stopped"); const move ='),
  );
  const seek = { op: "seek", step: 5, ...selection };
  const { client, json } = await connectAgent(project);
  try {
    const { handle } = await json("replay_open", { file });
    const read = (query: object) => json("replay_query", { handle, query });
    expect(await read({ ...seek, step: 2 })).toMatchObject({
      passed: true,
      verdict: "diverged",
      state: { values: { "Transform2D.x": 4 } },
    });
    for (const query of [
      seek,
      { op: "compare", from: 1, to: 5, ...selection },
      { op: "history", from: 1, to: 5, ...selection },
      { op: "events", from: 1, to: 5 },
      {
        op: "verify",
        mode: "candidate",
        assertion: { step: 5, entity: "player", field: "Transform2D.x", equals: 4 },
      },
    ]) {
      expect(await read(query)).toMatchObject({
        passed: false,
        cursor: 2,
        observed: { from: 0, through: 2 },
        summary: expect.stringContaining("stopped"),
      });
    }
    await Bun.write(
      artifact,
      JSON.stringify({
        ...bundle,
        evidence: { ...bundle.evidence, gaps: [{ step: 1, reason: "missing hash" }] },
      }),
    );
    expect(await queryCli(project, seek)).toMatchObject({
      code: 1,
      ok: false,
      result: { passed: false, cursor: 2 },
    });
  } finally {
    await client.close();
  }
}, 60000);

test("large raw recordings play locally while MCP enforces its project read limit", async () => {
  const project = await newProject("local-recording");
  const main = join(project, "src/main.ts");
  const template = await Bun.file(main).text();
  await Bun.write(
    main,
    'import { defineRawResource } from "@takten/ecs";\n' +
      'const packet = defineRawResource("Packet", 16384);\n' +
      template
        .replace("b.component(Player)", "b.component(Player).resource(packet)")
        .replace("[actions.resource]", "[actions.resource, packet]")
        .replace("const move =", "app.world.rawResource(packet)[0] = app.stepIndex; const move ="),
  );
  const binary = join(temp, "local-recording.replay");
  await succeed("run", project, "--steps", "512", "--record", binary);
  const recording = recordingFromBytes(await Bun.file(binary).bytes());
  const relative = "recordings/large.json";
  const path = join(project, relative);
  expect(await Bun.write(path, recordingToJson(recording))).toBeGreaterThan(MAX_REPRO_BYTES);
  const options = [project, "--source", "disk", "--json"];
  const opened = JSON.parse(await succeed("replay-inspect", path, ...options));
  expect(opened.result.retained).toEqual({ from: 0, through: 512 });
  const replay = JSON.parse(await succeed("replay", path, ...options));
  expect(replay.result.checked).toEqual({ from: 0, through: 512 });
  await succeed("check", ...options, "--frozen", "--target", "web");
  const agent = await connectAgent(project);
  try {
    const response = await agent.call("replay_open", { file: relative });
    expect(response.failed).toBe(true);
    expect(response.text).toContain(String(MAX_REPRO_BYTES));
  } finally {
    await agent.client.close();
  }
}, 60000);

test("project handles, pages, range, and replay work are bounded", async () => {
  const { project } = await fixture("pages", 3601);
  const agent = await connectAgent(project);
  const other = await connectAgent(await newProject("other"));
  try {
    const { handle } = await agent.json("replay_open", { file });
    const query = { op: "events", from: 1, to: 8, limit: 2 };
    const first = await agent.json("replay_query", { handle, query });
    expect(first.rows.map((event: { step: number }) => event.step)).toEqual([1, 2]);
    const page = { ...query, cursor: first.nextCursor };
    const second = await agent.json("replay_query", { handle, query: page });
    expect(second.rows.map((event: { step: number }) => event.step)).toEqual([3, 4]);
    expect((await agent.call("replay_query", { handle, query: { ...page, to: 7 } })).failed).toBe(
      true,
    );
    expect((await other.call("replay_query", { handle, query })).failed).toBe(true);
    expect((await other.call("replay_close", { handle })).failed).toBe(true);
    expect((await agent.call("replay_open", { file: "../other/takten.json" })).failed).toBe(true);
    for (const step of [3601, 3602]) {
      const result = await agent.json("replay_query", { handle, query: { op: "seek", step } });
      expect(result).toMatchObject({
        passed: false,
        retained: { from: 0, through: 3601 },
        observed: null,
      });
      expect(result.summary).toContain(step === 3601 ? "work" : "outside");
    }
    expect(
      (await agent.call("replay_query", { handle, query: { ...query, limit: 101 } })).failed,
    ).toBe(true);
  } finally {
    await other.client.close();
    await agent.client.close();
  }
}, 60000);

test("idle expiry releases a private snapshot", async () => {
  const { project } = await fixture("idle");
  const tools = await openTestTools(project);
  const replay = replayTools(tools.host);
  const run = (name: string, args: object) =>
    Effect.suspend(() => {
      const work = replay.tools.find((tool) => tool.name === name)!.run(args);
      return Effect.isEffect(work) ? work : Effect.promise(() => work);
    });
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const [opened] = yield* run("replay_open", { file });
        if (opened?.type !== "text") throw new Error("expected an inspection");
        const { handle } = JSON.parse(opened.text);
        yield* TestClock.adjust("6 minutes");
        const result = yield* Effect.result(run("replay_query", { handle, query: { op: "open" } }));
        expect(Result.isFailure(result) && String(result.failure)).toContain("expired");
      }).pipe(Effect.provide(TestClock.layer())),
    );
  } finally {
    await Effect.runPromise(replay.close());
    await tools.dispose();
  }
}, 60000);

test("MCP cancellation after entering a replay stops the scan and releases the inspection", async () => {
  const { project, main, source } = await fixture("cancel", 1200);
  await Bun.write(
    main,
    source.replace(
      'const move = input.vector("move");',
      `
    if(app.stepIndex===20) console.warn("entered-scan");
    if(app.stepIndex===1199) console.warn("finished-scan");
    const move = input.vector("move");`,
    ),
  );
  const client = new Client({ name: "cancel", version: "1" });
  const transport = new StdioClientTransport({
    command: join(import.meta.dir, "../src/main.ts"),
    args: ["mcp", project],
    env: process.env as Record<string, string>,
    stderr: "pipe",
  });
  const controller = new AbortController();
  let output = "";
  transport.stderr!.on("data", (chunk) => {
    output += String(chunk);
    if (output.includes("entered-scan")) controller.abort();
  });
  await client.connect(transport);
  try {
    const opened = await client.callTool({ name: "replay_open", arguments: { file } });
    const { handle } = Schema.decodeUnknownSync(Schema.Struct({ handle: Schema.String }))(
      opened.structuredContent,
    );
    expect(typeof handle).toBe("string");
    const work = client.callTool(
      { name: "replay_query", arguments: { handle, query: { op: "seek", step: 1200 } } },
      undefined,
      { signal: controller.signal },
    );
    await expect(work).rejects.toThrow();
    const after = await client.callTool({
      name: "replay_query",
      arguments: { handle, query: { op: "open" } },
    });
    expect(after.isError).toBe(true);
    expect(output).toContain("entered-scan");
    expect(output).not.toContain("finished-scan");
  } finally {
    await client.close();
  }
}, 60000);

test("comparing 11 and 12 in an attached session preserves its unsaved edit", async () => {
  const { project, artifact } = await fixture("attached");
  const tools = await openTestTools(project);
  const live = await tools.serveLive({ port: 0, authoring: await loadAuthoring(tools.project) });
  const { client, json } = await connectAgent(project);
  const original = await Bun.file(artifact).text();
  const disk = await Bun.file(join(project, SCENE)).text();
  try {
    await live.documents.run(
      "component.set",
      { file: SCENE, entity: "player", component: "Transform2D", fields: { x: 30 } },
      "user:editor",
    );
    const pending = await json("list");
    const query = { op: "compare", from: 11, to: 12, ...selection };
    const { handle } = await json("replay_open", { file });
    const result = await json("replay_query", { handle, query });
    expect(result).toMatchObject({
      recordedCursor: 7,
      snapshot: { source: "session", revision: pending.revision },
      rows: [{ kind: "changed", field: "Transform2D.x", expected: 41, actual: 42 }],
    });
    expect((await queryCli(project, query)).result).toEqual(result);
    expect(await json("list")).toEqual(pending);
    expect(await Bun.file(artifact).text()).toBe(original);
    expect(await Bun.file(join(project, SCENE)).text()).toBe(disk);
  } finally {
    await client.close();
    await live.stop();
    await tools.dispose();
  }
}, 60000);
