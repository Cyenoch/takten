import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliIn, connectAgent } from "./testbed";

test("CLI and MCP report the same regional routing failure at one disk revision", async () => {
  const dir = await mkdtemp(join(tmpdir(), "takten-regions-"));
  const { succeed, engine } = cliIn(() => dir);
  const project = join(dir, "demo");
  try {
    await succeed("new", project, "--template", "fullstack-rpc");
    const file = join(project, "takten.json");
    const config = await Bun.file(file).json();
    const invalid = "https://name:credential@example.org";
    config.server.regions = [
      { region: "east", apiOrigin: invalid, allowedRoomOrigins: ["wss://rooms.example.org"] },
    ];
    await Bun.write(file, JSON.stringify(config));
    const response = await engine("check", project, "--source", "disk", "--json");
    expect(response.code).toBe(1);
    expect(response.stdout).not.toContain(invalid);
    const report = JSON.parse(response.stdout);
    const issue = report.problems.find(
      (p: { target?: string; code: string }) => p.target === "web" && p.code === "room-region",
    );
    expect(issue).toMatchObject({
      file: "takten.json",
      path: "/server/regions/0/apiOrigin",
      currentRevision: report.result.revision,
    });
    const { client } = await connectAgent(project);
    try {
      const check = await client.callTool({ name: "check", arguments: { source: "disk" } });
      expect(check.structuredContent).toMatchObject({
        ok: false,
        revision: report.result.revision,
        problems: expect.arrayContaining([issue]),
      });
      expect(JSON.stringify(check.structuredContent)).not.toContain(invalid);
    } finally {
      await client.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
