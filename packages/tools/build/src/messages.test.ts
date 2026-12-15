import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostEffect } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import { AuditServiceKey, BuildServiceKey, buildTools } from "./index";

setDefaultTimeout(60_000);

const temp = await mkdtemp(join(tmpdir(), "engine-messages-test-"));
const scopes: Scope.Closeable[] = [];
// The tools of a project watch it: they end with its test.
afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const label = (text: string, message = true, params?: string) => ({
  Transform2D: {},
  Text2D: { text, message, ...(params !== undefined && { params }) },
});

/** A project whose prefab `label` shows the message `prefab`, and whose scene has the given entities. */
async function newProject(
  name: string,
  prefab: string,
  entities: object,
  main = "",
  extraFiles: Readonly<Record<string, string>> = {},
) {
  const root = join(temp, name);
  const files: Record<string, string> = {
    "takten.json": JSON.stringify({
      name,
      i18n: {
        dir: "locales",
        source: "en",
        locales: ["de"],
      },
      plugins: [{ use: "@takten/build/messages", config: { used: ["item.*"] } }],
    }),
    "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
${main}`,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as text } from "@takten/text/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, text);
`,
    "locales/en.messages": JSON.stringify({
      "menu.start": "Start",
      "menu.open": "Open",
      "menu.close": "Close",
      "menu.old": "Old",
      "item.sword": "Sword",
      "hud.eggs": "{count, plural, one {# egg} other {# eggs}}",
      "save.at": "Saved {at, date, short}",
    }),
    "locales/de.messages": JSON.stringify({ "menu.old": "Alt" }),
    "prefabs/label.prefab": JSON.stringify({
      root: "root",
      entities: { root: label(prefab) },
    }),
    "scenes/main.scene": JSON.stringify({ entities }),
    ...extraFiles,
  };
  for (const [path, text] of Object.entries(files)) await Bun.write(join(root, path), text);
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  return Effect.runPromise(
    Effect.gen(function* () {
      const host = yield* createHostEffect();
      yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      yield* host.project.open(root);
      const build = yield* host.service(BuildServiceKey);
      const audit = yield* host.service(AuditServiceKey);
      return { host, build, audit };
    }).pipe(Scope.provide(scope)),
  );
}

test("a wrong key in a scene or prefab fails the build with its file, entity and field", async () => {
  const { build } = await newProject("wrong", "menu.strat", {
    right: label("menu.start"),
    wrong: label("menu.opne"),
    plain: label("not.a.key", false),
  });
  const { problems } = await Effect.runPromise(
    build.stage("web", await mkdtemp(join(temp, "out-"))),
  );
  expect(problems).toMatchObject([
    {
      code: "message-keys",
      message: `locales/en.messages has no message "menu.strat", used in:
  prefabs/label.prefab, entity "root", Text2D.text`,
    },
    {
      code: "message-keys",
      message: `locales/en.messages has no message "menu.opne", used in:
  scenes/main.scene, entity "wrong", Text2D.text`,
    },
  ]);
  await expect(Effect.runPromise(build.run("web"))).rejects.toThrow('entity "wrong", Text2D.text');
});

test("missing params and out-of-range dates in scene Text2D fail the build", async () => {
  const { build } = await newProject("bad-params", "menu.start", {
    missingCount: label("hud.eggs", true, ""),
    badDate: label("save.at", true, JSON.stringify({ at: 9e15 })),
    goodDate: label("save.at", true, JSON.stringify({ at: 1_700_000_000_000 })),
  });
  const { problems } = await Effect.runPromise(
    build.stage("web", await mkdtemp(join(temp, "out-params-"))),
  );
  const messages = problems.filter((p) => p.code === "message-keys").map((p) => p.message);
  expect(messages).toHaveLength(2);
  expect(messages.some((m) => m.includes('entity "missingCount"') && m.includes("count"))).toBe(
    true,
  );
  expect(messages.some((m) => m.includes('entity "badDate"') && m.includes("at"))).toBe(true);
});

test("the audit lists messages that nothing uses (recognizing CSV table cells as uses)", async () => {
  const { audit } = await newProject(
    "unused",
    "menu.start",
    {
      eggs: label("hud.eggs", true, JSON.stringify({ count: 2 })),
      saved: label("save.at", true, JSON.stringify({ at: 0 })),
    },
    `export const label = (open) => (open ? "menu.close" : "menu.open");`,
    {
      "tables/sample.csv": "id,label\n1,menu.open\n",
    },
  );
  const findings = await Effect.runPromise(audit.run());
  expect(findings.filter(({ severity }) => severity === "error")).toEqual([]);
  const unused = findings.filter(({ code }) => code === "unused-messages");
  expect(unused.map(({ message }) => /"([^"]+)"/.exec(message)?.[1])).toEqual(["menu.old"]);
});
