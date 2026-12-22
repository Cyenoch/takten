import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlayedGame, openPlayHost } from "@takten/build";
import { openEditor } from "@takten/editor";
import { openWebView } from "@takten/tools-host";
import { Effect } from "effect";

import { cliIn, finish, openTestTools, PIPES, SCENE } from "./testbed";

setDefaultTimeout(90_000);
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-authoring-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));
const { newProjectByCommand, succeed } = cliIn(() => temp);

async function contents(root: string) {
  const files = new Map<string, string>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const name = path.slice(root.length + 1);
    if (!name.startsWith(".takten/"))
      files.set(name, Bun.SHA256.hash(await Bun.file(path).bytes(), "hex"));
  }
  return files;
}

async function apply(project: string, commands: readonly object[]) {
  const file = join(temp, "edit.json");
  await Bun.write(file, JSON.stringify({ commands }));
  await succeed("apply", file, project, "--dry-run");
  await succeed("apply", file, project);
}

test("rule, occurrence and typed table edits change only their owning source", async () => {
  const project = await newProjectByCommand("edits");
  const config = join(project, "takten.json");
  const table = "tables/weapons.csv";
  await Bun.write(
    config,
    JSON.stringify({
      ...(await Bun.file(config).json()),
      tables: { schema: "src/tables.ts", dir: "tables" },
    }),
  );
  await Bun.write(
    join(project, "src/tables.ts"),
    `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const weapons = defineTable("weapons", {columns:{ id: col.id(), damage: col.int({ min: 1 }) }});
export default defineDatabase({ tables: { weapons } });`,
  );
  await Bun.write(join(project, table), "id,damage\nfork,12\n");
  await Bun.write(
    join(project, "src/edits.test.ts"),
    `import {test,expect} from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Tables } from "@takten/tables";
import { Transform2D } from "@takten/transform";
import { With } from "@takten/ecs";
import { Player } from "./components";
import { weapons } from "@project/tables";

test("the edited game loads the table and moves from the override", async () => {
  const game = await createTestGame(import.meta.dir);
  try {
    expect(game.app.get(Tables).get(weapons,"fork").damage).toBe(42);
    const [player] = game.entities(With(Player));
    if(!player) throw new Error("missing player");
    const x = () => game.app.world.get(player, Transform2D).x;
    expect(x()).toBe(15);
    game.platform.input.emit({type:"keydown",code:"KeyD"});
    game.step();
    expect(x()).toBe(20);
  } finally { game.close(); }
});`,
  );
  let before = await contents(project);
  const onlyChanged = async (file: string) => {
    const after = await contents(project);
    expect(
      [...new Set([...before.keys(), ...after.keys()])].filter(
        (key) => before.get(key) !== after.get(key),
      ),
    ).toEqual([file]);
    before = after;
  };
  const main = join(project, "src/main.ts");
  await Bun.write(main, (await Bun.file(main).text()).replace("SPEED = 240", "SPEED = 300"));
  await onlyChanged("src/main.ts");
  await apply(project, [
    {
      name: "component.set",
      input: { file: SCENE, entity: "player", component: "Transform2D", fields: { x: 15 } },
    },
  ]);
  await onlyChanged(SCENE);
  await apply(project, [
    { name: "table.patch", input: { file: table, upsert: { fork: { damage: 42 } } } },
  ]);
  await onlyChanged(table);
  await succeed("check", project);
  const run = await finish(
    Bun.spawn([process.execPath, "test", "src/edits.test.ts"], { cwd: project, ...PIPES }),
  );
  expect(run.code, run.stderr).toBe(0);
});

async function moveInInspector(project: string) {
  const tools = await openTestTools(project);
  try {
    const editor = await openEditor(tools.host, 0);
    try {
      await using view = await openWebView({ width: 1280, height: 800, chrome: true });
      await view.navigate(new URL("/#" + editor.token, editor.url).href);
      const waitFor = async (expression: string) => {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
          if (await view.evaluate(`Boolean(${expression})`)) return;
          await Bun.sleep(50);
        }
        throw new Error(
          `Missing ${expression}: ${await view.evaluate("document.body.innerText.slice(0,500)")}`,
        );
      };
      const row = "document.querySelector('[data-entity-id=\"player/player\"]')";
      await waitFor(row);
      await view.evaluate(row + ".click()");
      const field = "document.querySelector('[data-field-row=\"Transform2D.x\"] input')";
      await waitFor(field);
      await view.evaluate(`(() => {
        const input = ${field};
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "24");
        input.dispatchEvent(new Event("input", {bubbles:true}));
        input.dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true}));
      })()`);
      await waitFor('document.querySelector("[data-save-state-trigger]")');
      await view.evaluate('document.querySelector("[data-save-state-trigger]").click()');
      await waitFor('document.querySelector("[data-save-all-button]")');
      await view.evaluate('document.querySelector("[data-save-all-button]").click()');
      await waitFor('!document.querySelector("[data-save-state-trigger]")');
    } finally {
      await editor.stop?.();
    }
  } finally {
    await tools.dispose();
  }
}

test("Inspector and CLI save separate prefab overrides for the same playable scene", async () => {
  const project = await newProjectByCommand("placement");
  const readme = await Bun.file(join(project, "README.md")).text();
  const example = JSON.parse(readme.split("```json\n")[1]!.split("\n```")[0]!);
  await apply(project, [example.commands[0]]);
  await moveInInspector(project);
  await apply(project, [example.commands[1]]);
  await succeed("check", project);
  await succeed("run", project, "--seed", "7", "--steps", "1");
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* openPlayHost(project);
        const { game } = yield* PlayedGame.open(host, { width: 1280, height: 720, seed: 7 });
        const players = () => game.entities({ components: ["Player", "Transform2D"], limit: 3 });
        const positions = (player: number, partner: number) => [
          { id: "partner/player", components: { Transform2D: { x: partner } } },
          { id: "player/player", components: { Transform2D: { x: player } } },
        ];
        const start = yield* Effect.promise(players);
        expect(start.total).toBe(2);
        expect(start.entities).toMatchObject(positions(24, 80));
        yield* Effect.promise(() => game.frames({ keys: { KeyD: true } }, 1));
        expect((yield* Effect.promise(players)).entities).toMatchObject(positions(28, 84));
      }),
    ),
  );
});

test("clean regeneration reproduces preview and game hashes after a live edit", async () => {
  const project = await newProjectByCommand("regenerate");
  await apply(project, [
    {
      name: "component.set",
      input: { file: SCENE, entity: "player", component: "Transform2D", fields: { x: 12 } },
    },
  ]);
  await Bun.write(
    join(project, "src/live.test.ts"),
    `import { test, expect } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { With } from "@takten/ecs";
import { Transform2D } from "@takten/transform";
import { Player } from "./components";
test("discard a live change", async () => {
  const game = await createTestGame(import.meta.dir,{seed:7});
  try {
    const [player] = game.entities(With(Player));
    if(!player) throw new Error("missing player");
    game.app.world.setField(player, Transform2D, "x", 777);
    expect(game.app.world.get(player, Transform2D).x).toBe(777);
  } finally {game.close();}
});`,
  );
  const main = join(project, "src/main.ts");
  await Bun.write(main, (await Bun.file(main).text()).replace("SPEED = 240", "SPEED = 180"));
  const sources = await contents(project);
  const derived = join(project, ".takten");
  const regenerate = async () => {
    await rm(derived, { recursive: true });
    await succeed("types", project);
    const outputs = await contents(derived);
    expect(outputs.has("documents.ts")).toBe(true);
    const { result } = JSON.parse(
      await succeed("run", project, "--steps", "1", "--seed", "7", "--json"),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* openPlayHost(project);
          // The input sampler stores canvas size in the Arena. Match the headless viewport.
          const { game, state } = yield* PlayedGame.open(host, {
            width: 1280,
            height: 720,
            seed: 7,
          });
          expect(state.hash).toBe(result.initialHash);
          const first = yield* Effect.promise(() => game.frames({}, 1));
          expect(first).toMatchObject({ step: 1, hash: result.hash });
          const { entities } = yield* Effect.promise(() =>
            game.entities({ components: ["Player", "Transform2D"], limit: 2 }),
          );
          expect(entities).toMatchObject([{ components: { Transform2D: { x: 12 } } }]);
        }),
      ),
    );
    expect(await contents(project)).toEqual(sources);
    return { outputs, hash: result.hash, initial: result.initialHash };
  };
  const initial = await regenerate();
  const live = await finish(
    Bun.spawn([process.execPath, "test", "src/live.test.ts"], { cwd: project, ...PIPES }),
  );
  expect(live.code, live.stderr).toBe(0);
  expect(await contents(project)).toEqual(sources);
  expect(await regenerate()).toEqual(initial);
});
