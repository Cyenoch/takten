import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoring } from "@takten/build";
import { openEditor } from "@takten/editor";
import { openWebView } from "@takten/tools-host";
import { serializeDocument } from "@takten/scene";
import { openWebSocket, SessionClient, SOCKET_PATH } from "@takten/session/client";
import { cliIn, connectAgent, openTestTools } from "./testbed";

async function createLampProject(root: string): Promise<void> {
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({ name: "lamp-inspect", startScene: "scenes/cellar.scene" }),
  );
  await Bun.write(
    join(root, "src/authoring.ts"),
    `import { authoring as light2d } from "@takten/light2d/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map((l) => l.name), light2d: ["walls"] },
}).use(transform, light2d);
`,
  );
  await Bun.write(
    join(root, "src/main.ts"),
    `import { createApp } from "@takten/core";
import { light2dPlugin } from "@takten/light2d";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = Effect.fn("LampInspect.configure")(function* () {
  const platform = yield* Platform;
  return createApp()
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(light2dPlugin)
    .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender());
});
`,
  );
  await Bun.write(
    join(root, "prefabs/lamp.prefab"),
    JSON.stringify({
      root: "lamp",
      entities: {
        lamp: {
          Transform2D: {},
          PointLight2D: { color: "#ffb860", energy: 0.48, range: 520 },
        },
      },
    }),
  );
  await Bun.write(
    join(root, "scenes/cellar.scene"),
    JSON.stringify({
      entities: {
        ambient: { Transform2D: {} },
        "lamp-1": {
          prefab: "prefabs/lamp",
          overrides: { lamp: { Transform2D: { x: 1120, y: 344 } } },
        },
        "lamp-2": {
          prefab: "prefabs/lamp",
          overrides: { lamp: { Transform2D: { x: 2352, y: 344 } } },
        },
        "lamp-3": {
          prefab: "prefabs/lamp",
          overrides: { lamp: { Transform2D: { x: 800, y: 760 } } },
        },
        "lamp-4": {
          prefab: "prefabs/lamp",
          overrides: { lamp: { Transform2D: { x: 1900, y: 760 } } },
        },
      },
    }),
  );
  await Bun.write(
    join(root, "scenes/glasshouse.scene"),
    JSON.stringify({
      entities: {
        "lamp-5": {
          prefab: "prefabs/lamp",
          overrides: { lamp: { Transform2D: { x: 640, y: 240 } } },
        },
        "lamp-6": {
          prefab: "prefabs/lamp",
          overrides: { lamp: { Transform2D: { x: 1280, y: 240 } } },
        },
        "lamp-7": {
          prefab: "prefabs/lamp",
          overrides: { lamp: { Transform2D: { x: 640, y: 720 } } },
        },
        "lamp-8": {
          prefab: "prefabs/lamp",
          overrides: { lamp: { Transform2D: { x: 1280, y: 720 } } },
        },
      },
    }),
  );
}

test("Editor, CLI and MCP follow the same eight prefab occurrences through preview, commit and undo", async () => {
  const temp = await mkdtemp(join(tmpdir(), "takten-inspect-"));
  try {
    const root = join(temp, "game");
    await createLampProject(root);
    const tools = await openTestTools(root);
    const live = await tools.serveLive({ port: 0, authoring: await loadAuthoring(tools.project) });
    const socket = new URL(SOCKET_PATH, live.url);
    socket.protocol = "ws:";
    const editor = new SessionClient(
      openWebSocket(
        socket,
        live.token,
        (url, protocols) =>
          new WebSocket(url, {
            headers: { Origin: new URL(live.url).origin },
            protocols: [...protocols],
          } as never),
      ),
    );
    const { client, json, call } = await connectAgent(root);
    try {
      await editor.ready();
      const { succeed } = cliIn(() => temp);
      const session = live.documents.session;
      const field = {
        file: "scenes/cellar.scene",
        entity: "lamp-1/lamp",
        component: "PointLight2D",
        field: "range",
      };
      const set = (file: string, entity: string, range: number) => ({
        name: "component.set",
        input: { file, entity, component: field.component, fields: { range } },
      });
      const commands = [set("prefabs/lamp.prefab", "lamp", 560)];
      const query = { commands, limit: 2 };
      await editor.request({ type: "run", ...set(field.file, field.entity, 600) });
      const bytes = () =>
        [...session.documents].map(([file, doc]) => serializeDocument(doc, file, session.registry));
      const original = bytes();
      const trace = await editor.request({ type: "explain", ...field });
      expect(trace).toMatchObject({ effective: 600, inherited: 520, state: "overridden" });
      const firstSource = await editor.request({ type: "explain", ...field, limit: 1 });
      expect(firstSource).toMatchObject({
        complete: false,
        sources: [{ kind: "default", value: 200 }],
      });
      expect(
        (await json("explain", { ...field, limit: 1, cursor: firstSource.nextCursor })).sources,
      ).toMatchObject([{ file: "prefabs/lamp.prefab", value: 520 }]);
      for (const [name, input] of [
        ["explain", field],
        ["impact", query],
      ] as const) {
        await Bun.write(join(temp, "request.json"), JSON.stringify(input));
        const result = JSON.parse(await succeed(name, "request.json", root, "--json")).result;
        expect(result).toEqual(await json(name, input));
        if (name === "explain") expect(result).toEqual(trace);
      }
      const first = await editor.request({ type: "impact", ...query });
      expect(first).toMatchObject({
        affectedFiles: ["prefabs/lamp.prefab"],
        totals: { changed: 7, protected: 1 },
        complete: true,
      });
      expect(first.items).toHaveLength(2);
      const partial = await json("impact", { commands, maxEntities: 1 });
      expect(partial).toMatchObject({
        items: [],
        complete: false,
        totals: { changed: 0, protected: 0 },
      });
      expect(partial.nextCursor).toBeString();
      const resumed = await json("impact", {
        commands,
        maxEntities: 1,
        cursor: partial.nextCursor,
      });
      expect(resumed.nextCursor).not.toEqual(partial.nextCursor);
      const changedBatch = [set("prefabs/lamp.prefab", "lamp", 561)];
      expect(
        (await call("impact", { ...query, commands: changedBatch, cursor: first.nextCursor }))
          .failed,
      ).toBeTrue();
      expect(
        (await call("impact", { ...query, limit: 1, cursor: first.nextCursor })).failed,
      ).toBeTrue();
      const all = [...first.items];
      let cursor = first.nextCursor;
      while (cursor) {
        const next = await json("impact", { ...query, cursor });
        expect(next.items).toHaveLength(2);
        expect(next.totals).toEqual(first.totals);
        all.push(...next.items);
        cursor = next.nextCursor;
      }
      if (!all.every((item) => "entity" in item)) throw new Error("expected scene impacts");
      expect(new Set(all.map((i) => i.file + "#" + i.entity)).size).toBe(8);
      expect(all.map((i) => i.file + "#" + i.entity)).toEqual(
        all.map((i) => i.file + "#" + i.entity).sort(),
      );
      expect(all[0]).toMatchObject({ ...field, kind: "protected", before: 600, after: 600 });
      const scanned = [];
      let chunk = await json("impact", { commands, maxEntities: 12, limit: 2 });
      for (let page = 0; page < 24; page++) {
        scanned.push(...chunk.items);
        if (!chunk.nextCursor) break;
        chunk = await json("impact", {
          commands,
          maxEntities: 12,
          limit: 2,
          cursor: chunk.nextCursor,
        });
      }
      expect(chunk.complete).toBeTrue();
      expect(chunk.totals).toEqual(first.totals);
      expect(scanned).toEqual(all);
      expect(bytes()).toEqual(original);
      const verify = () => {
        for (const item of all) {
          const value = session.resolve(item.file).entities.get(item.entity)?.components[
            field.component
          ]?.[field.field];
          expect(value).toBe(item.after);
        }
      };
      await editor.request({
        type: "edit",
        label: "Light",
        expectedRevision: first.revision,
        commands,
      });
      verify();
      expect((await call("impact", { ...query, cursor: first.nextCursor })).failed).toBeTrue();
      await editor.request({ type: "undo" });
      expect(bytes()).toEqual(original);
      const agent = await json("impact", { commands });
      expect(agent.items).toEqual(all);
      const result = await client.callTool({
        name: "edit",
        arguments: { commands, expectedRevision: agent.revision },
      });
      expect(result.isError).not.toBeTrue();
      verify();
      await live.documents.undo(session.history.at(-1)!.source);
      expect(bytes()).toEqual(original);
    } finally {
      await client.close();
      editor.dispose();
      await live.stop();
      await tools.dispose();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60000);

test("Inspector targets overridden axes, restores selection on cancel and refreshes stale proposals", async () => {
  const temp = await mkdtemp(join(tmpdir(), "takten-inspector-"));
  try {
    const root = join(temp, "game");
    await createLampProject(root);
    const tools = await openTestTools(root);
    const editor = await openEditor(tools.host, 0);
    const agent = await connectAgent(root);
    try {
      await using view = await openWebView({ width: 1440, height: 960, chrome: true });
      await view.navigate(new URL("/#" + editor.token, editor.url).href);
      const wait = async (expression: string) => {
        const end = Date.now() + 12000;
        while (Date.now() < end) {
          if (await view.evaluate(`Boolean(${expression})`)) return;
          await Bun.sleep(40);
        }
        throw Error(
          `Missing ${expression}: ${await view.evaluate("document.body.innerText.slice(-1600)")}`,
        );
      };
      const row = "document.querySelector('[data-entity-id=\"lamp-2/lamp\"]')";
      const source =
        'document.querySelector(\'[data-field-row="PointLight2D.range"] button[aria-label*="PointLight2D.range"]\')';
      const dialog = "document.querySelector('[role=\"dialog\"]')";
      const input = dialog + '?.querySelector("input")';
      const click = async (expression: string) => {
        await wait(expression);
        await view.evaluate(expression + ".click()");
      };
      const button = (title: string) =>
        click(
          `[...document.querySelectorAll('[role="dialog"] button')].find(b=>b.textContent.trim()===${JSON.stringify(title)} && !b.disabled)`,
        );
      const propose = async (value: number) => {
        await click(source);
        await wait(input);
        await view.evaluate(`(() => {
          const input=${input};
          input.focus();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"${value}");
          input.dispatchEvent(new Event("input",{bubbles:true}));
          input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
          input.blur();
        })()`);
      };
      const field = {
        file: "scenes/cellar.scene",
        entity: "lamp-2/lamp",
        component: "PointLight2D",
        field: "range",
      };
      const editOther = async (range: number) => {
        const result = await agent.client.callTool({
          name: "edit",
          arguments: {
            commands: [
              {
                name: "component.set",
                input: {
                  file: field.file,
                  entity: "lamp-1/lamp",
                  component: field.component,
                  fields: { range },
                },
              },
            ],
          },
        });
        expect(result.isError).not.toBeTrue();
      };
      await wait(row);
      await editOther(600);
      await click(row);

      // Revert X through the axis menu. The remaining override should open Y directly.
      const position =
        'document.querySelector(\'[data-field-row="Transform2D.x"] button[aria-label^="Overridden"]\')';
      await click(position);
      const axis = (name: "x" | "y") =>
        `[...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.trim() === "Inspect Transform2D.${name}")`;
      await wait(axis("y"));
      expect(
        await view.evaluate(
          `[${axis("x")}, ${axis("y")}].every(item => item.scrollWidth <= item.clientWidth + 1 && item.getBoundingClientRect().right <= innerWidth)`,
        ),
      ).toBeTrue();
      await click(axis("y"));
      await wait(dialog + '?.innerText.includes("Transform2D.y")');
      await button("Cancel");
      await wait("!" + dialog);
      await click(position);
      await click(axis("x"));
      await wait(dialog + '?.innerText.includes("Transform2D.x")');
      await button("Preview revert");
      await button("Revert");
      await wait("!" + dialog);
      expect(await view.evaluate(position + '.getAttribute("aria-label")')).toBe(
        "Overridden · Transform2D.y",
      );
      await click(position);
      await wait(input);
      expect(await view.evaluate(dialog + ".innerText")).toContain("Transform2D.y");
      await button("Preview revert");
      await click(dialog + '.querySelector("summary")');
      await wait(dialog + '?.innerText.includes("344 → 0")');
      await button("Cancel");

      await propose(560);
      await button("Preview shared");
      await wait(dialog + '?.innerText.includes("7 changed · 1 protected")');
      await click(dialog + '.querySelector("summary")');
      await wait(dialog + '?.innerText.includes("glasshouse.scene")');
      expect(
        await view.evaluate(
          `[${dialog},...${dialog}.querySelectorAll("button,input")].every(el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=innerWidth)`,
        ),
      ).toBeTrue();
      await click(dialog + ".querySelector('button[title*=\"glasshouse.scene\"]')");
      await button("Cancel");
      await wait(row + '.getAttribute("aria-selected")==="true"');
      expect(await agent.json("explain", field)).toMatchObject({
        effective: 520,
        state: "inherited",
      });
      await propose(570);
      await button("Preview local");
      await wait(dialog + '?.innerText.includes("1 changed")');
      await button("Apply locally");
      await wait("!" + dialog);
      expect(await agent.json("explain", field)).toMatchObject({ effective: 570, inherited: 520 });
      await click(source);
      await button("Preview revert");
      await wait(dialog + '?.innerText.includes("1 changed")');
      await click(dialog + '.querySelector("summary")');
      await wait(dialog + '?.innerText.includes("570 → 520")');
      await button("Cancel");
      await propose(560);
      await button("Preview shared");
      await wait(dialog + '?.innerText.includes("7 changed")');
      await editOther(520);
      await button("Apply to prefab");
      await wait(dialog + '?.innerText.includes("Refresh preview")');
      expect(await view.evaluate(input + ".value")).toBe("560");
      expect(await agent.json("explain", field)).toMatchObject({ effective: 570, inherited: 520 });
      await button("Refresh preview");
      await wait(dialog + '?.innerText.includes("8 changed · 0 protected")');
      await button("Apply to prefab");
      await wait("!" + dialog);
      expect(await agent.json("explain", field)).toMatchObject({
        effective: 560,
        state: "inherited",
      });
    } finally {
      await agent.client.close();
      await editor.stop?.();
      await tools.dispose();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 90000);
