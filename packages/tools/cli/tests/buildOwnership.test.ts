import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cp, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { temporaryFolder, type TemporaryFolder } from "@takten/tools-host";

import { cliIn, configure } from "./testbed";

setDefaultTimeout(60_000);

let temp: TemporaryFolder;
const { engine, succeed } = cliIn(() => temp.path);

beforeAll(async () => {
  temp = await temporaryFolder("takten-ownership-");
  await succeed("new", "starter", "--template", "fullstack-rpc");
  await succeed("admin", "init", "starter");
});
afterAll(() => temp[Symbol.asyncDispose]());

async function fullstack(name: string) {
  const project = join(temp.path, name);
  await cp(join(temp.path, "starter"), project, { recursive: true, verbatimSymlinks: true });
  return project;
}

test("game builds reject admin modules reached through configured and generated entries", async () => {
  const project = await fullstack("game");
  const config = await Bun.file(join(project, "takten.json")).json();
  await Bun.write(
    join(project, "admin/game.ts"),
    'export * from "../src/client/main"; console.log("console only");',
  );
  await configure(project, { ...config, entry: "admin/game.ts" });
  const web = await engine("build", project, "--target", "web");
  expect(web.code, web.stderr).toBe(1);
  expect(web.stderr).toMatch(/admin\/game\.ts.*belongs to the admin console/);

  await configure(project, {
    ...config,
    plugins: [{ use: "@takten/build/subpackages", config: { entries: { play: "admin/game.ts" } } }],
  });
  const mini = await engine("build", project, "--target", "wechat");
  expect(mini.code, mini.stderr).toBe(1);
  expect(mini.stderr).toMatch(/admin\/game\.ts.*belongs to the admin console/);
});

test("server builds reject private admin imports and direct admin entries", async () => {
  const project = await fullstack("server");
  const config = await Bun.file(join(project, "takten.json")).json();
  await Bun.write(join(project, "admin/web/title.ts"), 'export const title = "console only";');
  await Bun.write(
    join(project, "src/server/main.ts"),
    'import { title } from "../../admin/web/title"; console.log(title);',
  );
  const server = await engine("build", project, "--target", "server");
  expect(server.code, server.stderr).toBe(1);
  expect(server.stderr).toMatch(/src\/server\/main\.ts.*admin\/web\/title/);

  await configure(project, { ...config, server: { apiEntry: "admin/web/title.ts" } });
  const api = await engine("build", project, "--target", "api");
  expect(api.code, api.stderr).toBe(1);
  expect(api.stderr).toMatch(/takten\.json.*admin\/web\/title\.ts/);

  await configure(project, {
    ...config,
    server: { workerEntry: "src/server/main.ts" },
    targets: { cloudflare: { mode: "worker" } },
  });
  const worker = await engine("build", project, "--target", "cloudflare");
  expect(worker.code, worker.stderr).toBe(1);
  expect(worker.stderr).toMatch(/src\/server\/main\.ts.*admin\/web\/title/);

  await Bun.write(
    join(project, "admin/web/console.wasm"),
    new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
  );
  await Bun.write(
    join(project, "src/server/main.ts"),
    'import mod from "../../admin/web/console.wasm"; export default { fetch() { return new Response(String(mod)); } };',
  );
  const wasm = await engine("build", project, "--target", "cloudflare");
  expect(wasm.code, wasm.stderr).toBe(1);
  expect(wasm.stderr).toMatch(/src\/server\/main\.ts.*admin\/web\/console\.wasm/);
});

test("only the server can use the shared admin contract and its revision tracks edits", async () => {
  const project = await fullstack("contract");
  const contract = join(project, "admin/api/src/contract.ts");
  const api = await Bun.file(contract).text();
  await Bun.write(contract, api + '\nexport const version = "contract-v1";');
  await Bun.write(
    join(project, "src/server/admin.ts"),
    'import { AdminApi, version } from "../../admin/api/src/contract"; console.log(AdminApi, version);',
  );
  await Bun.write(join(project, "src/server/main.ts"), 'import "./admin";');
  const build = ["build", project, "--target", "server", "--json"];
  const { result } = JSON.parse(await succeed(...build));
  const output = join(result.dir, "server.js");
  expect(await Bun.file(output).text()).toContain("contract-v1");

  const pinned = [...build, "--expected-revision", result.revision];
  await Bun.write(join(project, "admin/web/src/main.tsx"), "unfinished page");
  expect(JSON.parse(await succeed(...pinned)).result).toMatchObject({
    codeHash: result.codeHash,
    buildId: result.buildId,
  });
  await Bun.write(contract, api + '\nexport const version = "contract-v2";');
  const stale = await engine(...pinned);
  expect(stale.code).toBe(1);
  expect(stale.stdout).toContain("stale disk revision");
  expect(await Bun.file(output).text()).toContain("contract-v1");

  const main = join(project, "src/client/main.ts");
  await Bun.write(
    main,
    'void import("../../admin/api/src/contract");\n' + (await Bun.file(main).text()),
  );
  const client = await engine("build", project, "--target", "web");
  expect(client.code, client.stderr).toBe(1);
  expect(client.stderr).toMatch(/src\/client\/main\.ts.*admin\/api\/src\/contract/);
});

test.each(["../tsconfig.json", "..\\tsconfig.json"])(
  "a server revision pins the shared API mappings inherited from %s",
  async (parent) => {
    const project = await fullstack(parent.includes("\\") ? "api-windows" : "api-config");
    const admin = join(project, "admin");
    const selectRealm = (realm: string) =>
      Bun.write(
        join(admin, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { paths: { "@settings/target": ["./api/src/" + realm] } },
        }),
      );
    await Bun.write(join(admin, "api/tsconfig.json"), JSON.stringify({ extends: parent }));
    await Bun.write(join(admin, "api/src/east.ts"), 'export const realm = "realm-east";');
    await Bun.write(join(admin, "api/src/west.ts"), 'export const realm = "realm-west";');
    await Bun.write(
      join(admin, "api/src/settings.ts"),
      'export { realm } from "@settings/target";',
    );
    await Bun.write(
      join(project, "src/server/main.ts"),
      'import { realm } from "../../admin/api/src/settings"; console.log(realm);',
    );
    const build = ["build", project, "--target", "server", "--json"];
    await selectRealm("east");
    const { result } = JSON.parse(await succeed(...build));
    const output = join(result.dir, "server.js");
    expect(await Bun.file(output).text()).toContain("realm-east");

    await selectRealm("west");
    const stale = await engine(...build, "--expected-revision", result.revision);
    expect(stale.code).toBe(1);
    expect(stale.stdout).toContain("stale disk revision");
    expect(await Bun.file(output).text()).toContain("realm-east");
    const updated = JSON.parse(await succeed(...build)).result;
    expect(updated.codeHash).not.toBe(result.codeHash);
    expect(await Bun.file(output).text()).toContain("realm-west");
  },
);

test("a shared contract's isolated dependency is pinned without allowing unrelated installed files", async () => {
  const project = await fullstack("api-deps");
  const admin = join(project, "admin");
  const api = join(admin, "api");
  // Keep the install offline even on machines without a populated registry cache.
  await Bun.write(join(admin, "package.json"), '{"name":"console","workspaces":["api"]}');
  await Bun.write(
    join(api, "package.json"),
    '{"name":"contract","dependencies":{"shared":"file:../../../shared"}}',
  );
  await Bun.write(join(temp.path, "shared/package.json"), '{"name":"shared","version":"1.0.0"}');
  await Bun.write(join(temp.path, "shared/index.js"), 'export const version = "external-v1";');
  const install = Bun.spawnSync(
    [process.execPath, "install", "--offline", "--linker=isolated", "--ignore-scripts"],
    { cwd: admin },
  );
  expect(install.exitCode, install.stderr.toString()).toBe(0);
  const contract = join(api, "src/contract.ts");
  await Bun.write(contract, 'export { version } from "shared";');
  await Bun.write(
    join(project, "src/server/main.ts"),
    'import { version } from "../../admin/api/src/contract"; console.log(version);',
  );
  const build = ["build", project, "--target", "server"];
  const { result } = JSON.parse(await succeed(...build, "--json"));
  expect(await Bun.file(join(result.dir, "server.js")).text()).toContain("external-v1");
  const dependency = Bun.resolveSync("shared", api);
  expect(dependency.startsWith(await realpath(admin))).toBeTrue();
  await unlink(dependency);
  await Bun.write(dependency, 'export const version = "external-v2";');
  const stale = await engine(...build, "--expected-revision", result.revision);
  expect(stale.code).toBe(1);
  expect(stale.stderr).toContain("stale disk revision");

  await Bun.write(join(admin, "node_modules/private.js"), 'export const version = "private";');
  await Bun.write(contract, 'export { version } from "../../node_modules/private.js";');
  const rejected = await engine(...build);
  expect(rejected.code).toBe(1);
  expect(rejected.stderr).toMatch(/contract\.ts.*admin\/node_modules\/private\.js/);
});
