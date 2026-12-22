import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthoring } from "@takten/build";
import { cliIn, connectAgent, openTestTools, SCENE } from "./testbed";

test("CLI and MCP exchange exact plans across invocations and require host trust", async () => {
  const root = await mkdtemp(join(tmpdir(), "takten-script-cli-"));
  try {
    const { newProject, engine, succeed } = cliIn(() => root);
    const project = await newProject("game");
    const input = { script: "scripts/place.author.ts", seed: 2 };
    await Bun.write(join(root, "request.json"), JSON.stringify(input));
    await Bun.write(
      join(project, input.script),
      `
      export default ({seed}) => [{name:"entity.create",input:{file:"${SCENE}",entity:"lamp-"+seed}}];
    `,
    );
    expect((await engine("script", "request.json", project, "--json")).code).not.toBe(0);
    const untrusted = await connectAgent(project);
    try {
      expect((await untrusted.client.listTools()).tools.map((tool) => tool.name)).not.toContain(
        "script_preview",
      );
    } finally {
      await untrusted.client.close();
    }
    const { client, json } = await connectAgent(project, "--trust-scripts");
    try {
      const cli = await succeed("script", "request.json", project, "--trust-scripts", "--json");
      const plan = await json("script_preview", input);
      expect(plan).toEqual(JSON.parse(cli).result);
      await Bun.write(join(root, "plan.json"), cli);
      const receipt = JSON.parse(
        await succeed("script", "plan.json", project, "--trust-scripts", "--apply", "--json"),
      ).result;
      expect(receipt.changed).toEqual([SCENE]);
      expect(await json("script_apply", { plan })).toEqual({ ...receipt, replay: true });
      expect((await Bun.file(join(project, SCENE)).json()).entities["lamp-2"]).toEqual({});
      const second = await json("script_preview", { ...input, seed: 3 });
      expect((await json("script_apply", { plan: second })).changed).toEqual([SCENE]);
      expect((await Bun.file(join(project, SCENE)).json()).entities["lamp-3"]).toEqual({});
    } finally {
      await client.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test("CLI and MCP bind trusted scripts to the selected session or saved revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "takten-script-source-"));
  try {
    const { newProject, engine, succeed } = cliIn(() => root);
    const project = await newProject("game");
    const input = { script: "scripts/place.author.ts", seed: 7 };
    await Bun.write(join(root, "request.json"), JSON.stringify(input));
    await Bun.write(
      join(project, input.script),
      `export default ({files}) => [{
        name:"entity.create",input:{file:"${SCENE}",
          entity:JSON.parse(files["${SCENE}"]).entities.manual ? "live" : "saved"}
      }]`,
    );
    const tools = await openTestTools(project);
    const live = await tools.serveLive({
      port: 0,
      trustScripts: true,
      authoring: await loadAuthoring(tools.project),
    });
    const { client, call, json } = await connectAgent(project, "--trust-scripts");
    const cli = ["script", "request.json", project, "--trust-scripts", "--json"];
    const apply = ["script", "plan.json", project, "--trust-scripts", "--apply", "--json"];
    const saved = await Bun.file(join(project, SCENE)).text();
    try {
      const listed = await client.listTools();
      for (const name of ["script_preview", "script_apply"]) {
        const inputSchema = listed.tools.find((tool) => tool.name === name)?.inputSchema;
        expect(inputSchema?.properties).toHaveProperty("source");
        expect(inputSchema?.properties).toHaveProperty("expectedRevision");
      }
      await live.documents.run("entity.create", { file: SCENE, entity: "manual" }, "user:editor");
      const { revision } = await json("list");
      const disk = await json("list", { source: "disk" });
      const plan = await json("script_preview", { ...input, expectedRevision: revision });
      expect(plan).toMatchObject({ source: "session", revision, input });
      expect(plan.commands[0].input.entity).toBe("live");
      const diskPlan = await json("script_preview", {
        ...input,
        source: "disk",
        expectedRevision: disk.revision,
      });
      expect(diskPlan.commands[0].input.entity).toBe("saved");
      const diskCli = await succeed(
        ...cli,
        "--source",
        "disk",
        "--expected-revision",
        disk.revision,
      );
      expect(JSON.parse(diskCli).result).toEqual(diskPlan);
      await Bun.write(join(root, "plan.json"), diskCli);
      expect((await engine(...apply)).stdout).toContain("NOT_ALLOWED");
      expect((await call("script_apply", { plan: diskPlan })).text).toContain("NOT_ALLOWED");
      expect((await call("script_apply", { plan, source: "disk" })).text).toContain("CONFLICT");
      expect(
        (await call("script_apply", { plan, expectedRevision: disk.revision })).text,
      ).toContain("CONFLICT");
      expect((await engine(...cli, "--expected-revision", disk.revision)).stdout).toContain(
        "CONFLICT",
      );
      await Bun.write(join(root, "plan.json"), JSON.stringify(plan));
      expect((await engine(...apply, "--source", "disk")).stdout).toContain("CONFLICT");
      expect((await engine(...apply, "--expected-revision", disk.revision)).stdout).toContain(
        "CONFLICT",
      );
      expect(live.documents.session.history).toHaveLength(1);
      await live.documents.run("entity.create", { file: SCENE, entity: "another" }, "user:editor");
      const current = await json("list");
      const stale = await client.callTool({ name: "script_apply", arguments: { plan } });
      expect(stale.isError).toBeTrue();
      expect(stale._meta?.["takten/sessionError"]).toMatchObject({
        code: "CONFLICT",
        currentRevision: current.revision,
      });
      const refused = await engine(...apply);
      expect(refused.code).toBe(1);
      expect(JSON.parse(refused.stdout).problems[0]).toMatchObject({
        code: "CONFLICT",
        currentRevision: current.revision,
      });
      expect(live.documents.session.history).toHaveLength(2);
      const fresh = await json("script_preview", input);
      const selected = { plan: fresh, source: "session", expectedRevision: current.revision };
      const receipt = await json("script_apply", selected);
      expect(receipt.unsaved).toEqual([SCENE]);
      expect(await json("script_apply", selected)).toEqual({ ...receipt, replay: true });
      expect(live.documents.session.history).toHaveLength(3);
      expect(await Bun.file(join(project, SCENE)).text()).toBe(saved);
    } finally {
      await client.close();
      await live.stop();
      await tools.dispose();
    }
    expect((await engine(...apply)).stdout).toContain("no live session");
    expect(await Bun.file(join(project, SCENE)).text()).toBe(saved);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
