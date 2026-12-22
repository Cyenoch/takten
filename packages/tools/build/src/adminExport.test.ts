import { expect, test } from "bun:test";
import { readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { ENGINE_ROOT, temporaryFolder } from "@takten/tools-host";
import { Effect } from "effect";

import { exportAdminApi } from "./index";

async function setupAdminApi(projectPath: string) {
  const api = join(projectPath, "admin/api");
  const template = join(ENGINE_ROOT, "tools/cli/templates/admin/api");
  const pkg = await Bun.file(join(template, "package.json.txt")).json();
  const sdk = await Bun.file(join(ENGINE_ROOT, "api-client/package.json")).json();
  pkg.dependencies[sdk.name] = sdk.version;
  await Bun.write(join(api, "package.json"), JSON.stringify(pkg));
  for (const path of ["src/contract.ts", "src/index.ts"]) {
    await Bun.write(join(api, path), Bun.file(join(template, path + ".txt")));
  }
  await symlink(join(import.meta.dir, "../node_modules"), join(api, "node_modules"), "junction");
  return api;
}

test("admin export accepts local names in browser code and declarations but rejects free globals", async () => {
  await using project = await temporaryFolder("takten-admin-export-");
  const api = await setupAdminApi(project.path);
  const entry = join(api, "src/index.ts");
  const source =
    (await Bun.file(entry).text()) +
    `
    export type Handler = (process: number) => number;
    export function compute(process: number, Bun: number, require: () => number) {
      return () => process + Bun + require();
    }
  `;
  await Bun.write(entry, source);
  const { path } = await Effect.runPromise(exportAdminApi(project.path));
  const archive = await new Bun.Archive(await Bun.file(path).bytes()).files();
  expect(await archive.get("package/index.d.ts")!.text()).toContain("compute");
  const openApi = await archive.get("package/openapi.json")!.json();
  const issue = openApi.paths["/api/admin/players/{playerId}/credits"].post;
  expect(issue.parameters).toContainEqual(
    expect.objectContaining({
      name: "X-Admin-Context",
      required: true,
      schema: { type: "string", pattern: "^[!-~]+$" },
    }),
  );
  for (const name of ["process", "Bun", "require"]) {
    await Bun.write(entry, source + `\nvoid ${name};`);
    await expect(Effect.runPromise(exportAdminApi(project.path))).rejects.toThrow(
      `${name} is not available in an admin browser client`,
    );
  }
});

test("admin export detects module resolution shifts during export and preserves the previous archive", async () => {
  await using project = await temporaryFolder("takten-admin-shift-");
  const api = await setupAdminApi(project.path);
  const groupSource = `
    import { AdminAuth } from "@takten/api-client/admin";
    import { Schema } from "effect";
    import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

    export const extra = HttpApiGroup.make("extra")
      .add(HttpApiEndpoint.get("ping", "/api/admin/ping", { success: Schema.String }))
      .middleware(AdminAuth);
  `;
  await Bun.write(join(api, "src/groups/index.ts"), groupSource);
  const contract = join(api, "src/contract.ts");
  const baseContract = `
    import { ReadOnlyAdminApi } from "@takten/api-client/admin";
    import { extra } from "./groups";

    export const AdminApi = ReadOnlyAdminApi.add(extra);
  `;
  await Bun.write(contract, baseContract);

  const { path } = await Effect.runPromise(exportAdminApi(project.path));
  const before = await Bun.file(path).bytes();

  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      ready.resolve();
      return release.promise;
    },
  });
  try {
    await Bun.write(
      contract,
      baseContract + "\nawait fetch(" + JSON.stringify(server.url.href) + ");\n",
    );
    const pending = Effect.runPromise(exportAdminApi(project.path));
    await Promise.race([ready.promise, pending]);
    await Bun.write(join(api, "src/groups.ts"), groupSource);
    release.resolve(new Response("ok"));
    await expect(pending).rejects.toThrow("changed during export");
    expect(await Bun.file(path).bytes()).toEqual(before);
    expect((await readdir(api)).filter((file) => file.startsWith(".export-"))).toEqual([]);
  } finally {
    release.resolve(new Response("ok"));
    await server.stop(true);
  }
});
