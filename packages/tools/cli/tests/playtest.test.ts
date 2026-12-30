import { expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Schema } from "effect";
import { cliIn, connectAgent, SCENE } from "./testbed";

const fixture = resolve(import.meta.dir, "../../../../examples/landing-room");
const change = (entity: string, fields: Record<string, number>) => ({
  name: "component.set",
  input: { file: SCENE, entity, component: "Transform2D", fields },
});

async function copyRoom() {
  const dir = await mkdtemp(join(tmpdir(), "takten-landing-"));
  const project = join(dir, "room");
  await cp(fixture, project, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (path) =>
      !path.endsWith(".takten") && !path.endsWith("node_modules") && !path.endsWith("dist"),
  });
  return { dir, project };
}

async function openRoom() {
  const { dir, project } = await copyRoom();
  const { engine } = cliIn(() => dir);
  const succeed = async (...args: string[]) => {
    const { code, stdout, stderr } = await engine(...args);
    expect(code, stderr + stdout.slice(0, 500)).toBe(0);
    return stdout;
  };
  const { client, json, call } = await connectAgent(project).catch(async (error: unknown) => {
    await rm(dir, { recursive: true, force: true });
    throw error;
  });
  const run = (opts: Record<string, unknown> = {}) => json("playtest", opts);
  const previewEdit = (commands: object[]) => json("edit", { commands, dryRun: true });
  const edit = async (commands: object[]) => {
    const preview = await previewEdit(commands);
    const result = await client.callTool({
      name: "edit",
      arguments: { commands, expectedRevision: preview.revision },
    });
    expect(result.isError).toBeFalsy();
    return Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.NonEmptyString }))(
      result.structuredContent,
    );
  };
  const cli = async (...args: string[]) =>
    JSON.parse(await succeed("playtest", project, "--target", "ledge", "--json", ...args)).result;
  return {
    project,
    call,
    run,
    edit,
    previewEdit,
    cli,
    succeed,
    async [Symbol.asyncDispose]() {
      try {
        await client.close();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

test("CLI and MCP preserve a missed jump and replay a guarded repair from a fresh snapshot", async () => {
  await using room = await openRoom();
  const { project, call, run, edit, cli, succeed } = room;
  const inspect = JSON.parse(
    await succeed("playtest", project, "--mode", "inspect", "--json"),
  ).result;
  expect(await run({ mode: "inspect" })).toEqual(inspect);
  await edit([change("loft", { x: 333 })]);
  const before = await run({ target: "loft" });
  expect(before.verdict).toBe("failed");
  expect(before.goals[0].attempts[0].replay.verdict).toBe("verified");
  const commands = [change("loft", { x: 282 })];
  const preview = await room.previewEdit(commands);
  await edit([change("loft", { x: 329 }), change("enemy0", { x: 25 })]);
  expect((await call("edit", { commands, expectedRevision: preview.revision })).failed).toBeTrue();
  expect((await call("playtest", { expectedRevision: before.revision })).failed).toBeTrue();
  const accepted = await edit(commands);
  const after = await run({ expectedRevision: accepted.revision });
  expect(after.verdict, after.goals.map((g: { reason?: string }) => g.reason).join(" ")).toBe(
    "witnessed",
  );
  expect(after.revision).not.toBe(before.revision);
  expect(after.steps).toBe(376);
  expect(after.goals.map((goal: { target: string }) => goal.target)).toEqual([
    "ledge",
    "lift",
    "loft",
  ]);
  expect(after.goals[1].attempts.map((attempt: { phase: number }) => attempt.phase)).toEqual([
    20, 60,
  ]);
  expect(after.goals[1].attempts[1].landing.map((contact: { y: number }) => contact.y)).toEqual([
    127, 128, 129,
  ]);
  expect(after.goals[2].attempts[0].jumps).toEqual([4, 21]);
  expect((await Bun.file(join(project, SCENE)).json()).entities.enemy0.Transform2D.x).toBe(25);
  for (const goal of after.goals) {
    const attempt = goal.attempts.at(-1);
    expect(attempt.landing).toHaveLength(3);
    expect(attempt.images.map((image: { step: number }) => image.step)).toEqual([
      0,
      attempt.landing[2].step,
    ]);
    expect(attempt.replay.verdict).toBe("verified");
    expect(attempt.controls.map((control: { step: number }) => control.step)).toEqual(
      attempt.jumps,
    );
    for (const control of attempt.controls) {
      expect(control.replay.verdict).toBe("verified");
      expect(control.velocityY).not.toBe(-408);
    }
    for (const image of attempt.images) {
      expect(image.visible.map((sample: { id: string }) => sample.id).sort()).toEqual([
        "enemy0",
        "enemy1",
        "enemy2",
        goal.target,
      ]);
    }
  }
  expect(after.goals[2].attempts[0].recording).not.toBe(before.goals[0].attempts[0].recording);
  expect((await cli()).goals[0].attempts[0].hash).toBe(after.goals[0].attempts[0].hash);
}, 90_000);

test("CLI and MCP reject a false landing and exhaust the routes through a sensor", async () => {
  await using room = await openRoom();
  const { run, edit, cli } = room;
  expect(await run({ target: "lift", budget: 68 })).toMatchObject({
    verdict: "incomplete",
    steps: 68,
    goals: [{ reason: "step-budget" }],
  });
  expect(await run({ target: "ledge", mode: "headless" })).toMatchObject({
    verdict: "incomplete",
    goals: [{ reason: "visual-checkpoint" }],
  });
  for (const result of [await cli("--claim", "2"), await run({ target: "ledge", claim: 2 })]) {
    expect(result).toMatchObject({
      verdict: "failed",
      goals: [{ reason: "claimed-landing-step" }],
    });
  }
  await edit([
    {
      name: "component.set",
      input: {
        file: SCENE,
        entity: "ledge",
        component: "Collider2D",
        fields: { isSensor: true, oneWay: false },
      },
    },
  ]);
  for (const result of [
    await cli("--mode", "finite"),
    await run({ target: "ledge", mode: "finite" }),
  ]) {
    expect(result).toMatchObject({
      verdict: "impossible-within-list",
      goals: [{ attempts: [{ contacts: [], replay: { verdict: "verified" } }] }],
    });
  }
}, 90_000);

test("missing actors, hidden platforms and an incorrect camera invalidate a room", async () => {
  await using fixture = await openRoom();
  const { project, run, edit } = fixture;
  await edit([
    {
      name: "component.set",
      input: {
        file: SCENE,
        entity: "loft",
        component: "Primitive2D",
        fields: { visible: false },
      },
    },
  ]);
  expect((await run({ target: "loft" })).goals[0].reason).toBe("visual-checkpoint");
  await edit([{ name: "entity.delete", input: { file: SCENE, entity: "enemy1" } }]);
  expect((await run({ target: "lift" })).goals[0].reason).toBe("enemy-count");
  const definition = join(project, "playtest.json");
  const room = await Bun.file(definition).json();
  await Bun.write(definition, JSON.stringify({ ...room, camera: "enemy0" }));
  expect((await run({ target: "ledge", source: "disk" })).goals[0].reason).toBe(
    "visual-checkpoint",
  );
}, 90_000);

test("patrols and platform pixels must belong to visible actors", async () => {
  await using fixture = await openRoom();
  const scene = join(fixture.project, SCENE);
  const original = await Bun.file(scene).json();
  const actors = structuredClone(original);
  actors.entities.enemy0 = { Enemy: {} };
  await Bun.write(scene, JSON.stringify(actors));
  expect(await fixture.run({ target: "ledge", source: "disk" })).toMatchObject({
    verdict: "failed",
    goals: [{ reason: "enemy-count" }],
  });
  const hidden = structuredClone(original);
  for (const id of ["enemy0", "enemy1", "enemy2"]) hidden.entities[id].Primitive2D.visible = false;
  await Bun.write(scene, JSON.stringify(hidden));
  expect(await fixture.run({ target: "ledge", source: "disk" })).toMatchObject({
    verdict: "incomplete",
    goals: [{ reason: "enemy-visibility" }],
  });
  const impostor = structuredClone(original);
  const loft = impostor.entities.loft;
  impostor.entities.decoration = {
    Transform2D: loft.Transform2D,
    Primitive2D: { ...loft.Primitive2D, width: 3, height: 3, zIndex: 10 },
  };
  loft.Primitive2D.visible = false;
  await Bun.write(scene, JSON.stringify(impostor));
  expect(await fixture.run({ target: "loft", source: "disk" })).toMatchObject({
    verdict: "incomplete",
    goals: [{ reason: "visual-checkpoint" }],
  });
  loft.Primitive2D.visible = true;
  await Bun.write(scene, JSON.stringify(impostor));
  expect((await fixture.run({ target: "loft", source: "disk" })).verdict).toBe("incomplete");
}, 90_000);

test("lift cycles and jump controls consume the search budget across candidates", async () => {
  await using fixture = await openRoom();
  const definition = join(fixture.project, "playtest.json");
  const room = await Bun.file(definition).json();
  const run = (target: string, options: Record<string, unknown> = {}) =>
    fixture.run({ source: "disk", target, ...options });
  const invalid = structuredClone(room);
  invalid.targets[1].period = 7;
  await Bun.write(definition, JSON.stringify(invalid));
  const wrong = await run("lift");
  expect(wrong.goals[0].reason).toBe("lift-period");
  expect(wrong.goals[0].attempts[0]).not.toHaveProperty("phase");
  const short = structuredClone(room);
  short.targets[1].runs = [{ ...short.targets[1].runs[1], steps: 32 }];
  await Bun.write(definition, JSON.stringify(short));
  expect(await run("lift")).toMatchObject({
    verdict: "incomplete",
    goals: [{ reason: "lift-cycle-incomplete" }],
  });
  short.targets[1].runs.push(room.targets[1].runs[1]);
  await Bun.write(definition, JSON.stringify(short));
  expect(await run("lift")).toMatchObject({ verdict: "witnessed", steps: 261 });
  const routes = structuredClone(room);
  routes.targets[0].runs.unshift({ ...routes.targets[0].runs[0], wait: 1 });
  await Bun.write(definition, JSON.stringify(routes));
  for (const mode of ["search", "finite"]) {
    const later = await run("ledge", { mode });
    expect(later.verdict).toBe("witnessed");
    expect(later.steps).toBe(104);
    expect(later.goals[0].attempts[0].failure).toBe("jump-from-spawn");
  }
  await Bun.write(definition, JSON.stringify(room));
  expect(await run("ledge", { budget: 51 })).toMatchObject({
    verdict: "incomplete",
    steps: 51,
    goals: [{ reason: "step-budget" }],
  });
}, 90_000);

test("a patrol, lift and jump must respond to the declared inputs and timings", async () => {
  await using fixture = await openRoom();
  const main = join(fixture.project, "src/main.ts");
  const source = await Bun.file(main).text();
  for (const [from, to, target, reason] of [
    ["world.tick % 96 < 48 ? -60 : 60", "-6", "lift", "lift-period"],
    ["body.vy = -408", "body.vy = -400", "ledge", "jump-impulse"],
    ['input.justPressed("jump")', "body.vx !== 0 && body.grounded", "ledge", "unassisted-jump"],
    [
      'input.justPressed("jump")',
      '(body.grounded ? input.justPressed("jump") : world.tick === 20)',
      "loft",
      "unassisted-jump",
    ],
    [
      "position.x += world.tick % 60 < 30 ? 0.5 : -0.5",
      "position.x += 0",
      "ledge",
      "enemy-inactive",
    ],
  ] as const) {
    await Bun.write(main, source.replace(from, to));
    const result = await fixture.run({ source: "disk", target });
    expect(result.goals[0].reason, to).toBe(reason);
    expect(result.verdict).toBe("failed");
  }
}, 90_000);

test("MCP cancellation keeps the captured files until the running App releases them", async () => {
  const { dir, project } = await copyRoom();
  const { promise: disposing, resolve: started } = Promise.withResolvers<void>();
  const { promise: release, resolve: finish } = Promise.withResolvers<void>();
  const events: string[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/disposing") {
        started();
        await release;
      } else events.push(await request.text());
      return new Response();
    },
  });
  const main = join(project, "src/main.ts");
  const source = await Bun.file(main).text();
  await Bun.write(join(project, "assets/trace.txt"), "snapshot");
  await Bun.write(
    main,
    source.replace(
      "if (!headless) app.use(pixiShapes());",
      `if (!headless) app.use(pixiShapes());
    else app.startup((game) => {
      game.onDispose(() => Effect.gen(function* () {
        yield* Effect.promise(() => fetch("${server.url}disposing"));
        const body = yield* platform.fetchText("trace.txt").pipe(Effect.orDie);
        yield* Effect.promise(() => fetch("${server.url}done", { method:"POST", body }));
      }));
    });`,
    ),
  );
  const { client } = await connectAgent(project);
  try {
    const controller = new AbortController();
    const pending = client.callTool(
      { name: "playtest", arguments: { target: "ledge", mode: "headless" } },
      undefined,
      { signal: controller.signal },
    );
    await Promise.race([
      disposing,
      pending.then((result) => {
        throw new Error(JSON.stringify(result).slice(0, 400));
      }),
    ]);
    controller.abort();
    await expect(pending).rejects.toThrow();
    const listing = client.listTools().then(() => {
      events.push("list");
    });
    finish();
    await listing;
    expect(events).toEqual(["snapshot", "list"]);
  } finally {
    finish();
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
