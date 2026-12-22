import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { enginePackageDir, openWebView } from "@takten/tools-host";

import { createProject } from "../src/newProject";
import { cliIn, engineIn, finish, PIPES } from "./testbed";

setDefaultTimeout(60_000);
let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-admin-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));
const { succeed, engine } = cliIn(() => temp);

test("admin init installs a complete starter once, preserving the game and edited files", async () => {
  const project = join(temp, "full stack");
  await succeed("new", project, "--template", "fullstack-rpc");
  const admin = join(project, "admin");
  await Bun.write(join(project, "package.json"), '{"name":"existing","private":true}');
  await Bun.write(join(project, "bun.lock"), "existing lock");
  const readGame = () =>
    Promise.all(
      ["package.json", "bun.lock", "takten.json", "tsconfig.json", "src/server/main.ts"].map(
        (file) => Bun.file(join(project, file)).text(),
      ),
    );
  const before = await readGame();
  expect(await succeed("admin", "--help")).toMatch(/init[\s\S]*export/);
  const attempts = await Promise.all([
    engineIn(project, "admin", "init"),
    engine("admin", "init", project),
  ]);
  expect(attempts.map((x) => x.code).sort()).toEqual([0, 1]);
  expect(attempts.find((x) => x.code === 0)?.stdout).toMatch(/bun install[\s\S]*bun run dev/);
  expect(attempts.find((x) => x.code === 1)?.stderr).toContain("admin");
  expect(await readGame()).toEqual(before);
  const page = join(admin, "web/src/main.tsx");
  expect(await Bun.file(page).exists()).toBe(true);
  expect(await Bun.file(join(admin, ".gitignore")).exists()).toBe(true);
  expect(await Bun.file(join(admin, "demo/main.ts")).exists()).toBe(true);
  expect(await Bun.file(join(admin, "web/tsconfig.json")).json()).toMatchObject({
    compilerOptions: { jsx: "react-jsx" },
  });
  await Bun.write(page, "const unfinished: number = 'only the console';");
  expect((await engine("admin", "init", project)).code).toBe(1);
  expect(await Bun.file(page).text()).toContain("only the console");
  expect((await readdir(project)).filter((file) => file.startsWith(".admin-init-"))).toEqual([]);
  await Bun.write(join(admin, "web/invalid.scene"), "unfinished");
  await Bun.write(join(admin, "web/src/invalid.d.ts"), "invalid declaration");
  await succeed("types", project);
  await succeed("check", project);
  const main = join(project, "src/client/main.ts");
  await Bun.write(join(admin, "private.ts"), 'export const marker = "admin only";');
  await Bun.write(
    join(project, "src/client/shared.ts"),
    'export { marker } from "../../admin/private";',
  );
  await Bun.write(
    main,
    'import { marker } from "./shared"; console.log(marker);\n' + (await Bun.file(main).text()),
  );
  const build = await engine("build", project, "--target", "web");
  expect(build.code).toBe(1);
  expect(build.stderr).toMatch(/shared\.ts.*admin\/private/);
});

test("admin init refuses even a dangling link without writing through it", async () => {
  const project = await createProject(join(temp, "linked"));
  const outside = join(temp, "outside");
  await symlink(outside, join(project, "admin"), "dir");
  const result = await engineIn(project, "admin", "init");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("admin");
  expect(existsSync(outside)).toBe(false);
});

async function apiOnly(name: string) {
  const project = await createProject(join(temp, name));
  await succeed("admin", "init", project);
  const admin = join(project, "admin");
  const api = join(admin, "api");
  for (const entry of await readdir(admin)) {
    if (entry !== "api") await rm(join(admin, entry), { recursive: true });
  }
  const modules = join(api, "node_modules");
  await mkdir(join(modules, "@takten"), { recursive: true });
  await symlink(
    enginePackageDir("@takten/api-client")!,
    join(modules, "@takten/api-client"),
    "junction",
  );
  await symlink(
    dirname(Bun.resolveSync("effect/package.json", import.meta.dir)),
    join(modules, "effect"),
    "junction",
  );
  return { project, api, contract: join(api, "src/contract.ts") };
}

test("admin writes retain the site origin without sending the player URL", async () => {
  const { api } = await apiOnly("browser");
  const build = await Bun.build({ entrypoints: [join(api, "src/index.ts")], target: "browser" });
  const writes: { origin: string | null; referer: string | null }[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/client.js") return new Response(build.outputs[0]);
      if (pathname === "/api/admin/session") {
        return Response.json({
          operatorId: "admin",
          target: "test",
          context: "test-operator",
          permissions: ["roles.manage"],
        });
      }
      if (pathname === "/api/admin/roles" && request.method === "POST") {
        writes.push({
          origin: request.headers.get("origin"),
          referer: request.headers.get("referer"),
        });
        return Response.json({
          id: "staff",
          name: "Staff",
          permissions: [],
          builtIn: false,
          version: 1,
        });
      }
      if (pathname !== "/players/123") return new Response(null, { status: 404 });
      return new Response("<!doctype html><title>Admin</title>", {
        headers: {
          "Content-Type": "text/html",
          "Referrer-Policy": searchParams.get("policy")!,
        },
      });
    },
  });
  await using view = await openWebView({ width: 400, height: 300 });
  for (const policy of ["no-referrer", "same-origin"]) {
    await view.navigate(new URL("/players/123?policy=" + policy, server.url).href);
    await view.evaluate(`(async () => {
      const { connectAdmin } = await import("/client.js");
      const admin = await connectAdmin();
      await admin.roles.create({ payload: { name: "Staff", permissions: [] } });
    })()`);
  }
  expect(writes).toHaveLength(2);
  for (const write of writes) {
    expect(write.origin).toBe(server.url.origin);
    expect([null, server.url.href]).toContain(write.referer);
  }
});

test("admin export produces an installable browser package and rejects invalid revisions before replacement", async () => {
  const { project, api, contract } = await apiOnly("portable");
  const { result } = JSON.parse(await succeed("admin", "export", project, "--json"));
  expect(result).toMatchObject({ name: "@project/admin-api", version: "0.1.0" });
  const previous = await Bun.file(result.path).bytes();
  const contents = await new Bun.Archive(previous).files();
  const manifest = await contents.get("package/package.json")!.json();
  expect(manifest.dependencies).toEqual(
    (await Bun.file(join(api, "package.json")).json()).dependencies,
  );
  expect(manifest.exports["."]).toEqual({ types: "./index.d.ts", default: "./index.js" });
  expect(manifest.exports["./openapi.json"]).toBe("./openapi.json");
  for (const [path, blob] of contents) {
    expect(path).toMatch(/^package\/(?:package\.json|index\.js|[\w.-]+\.d\.ts|openapi\.json)$/);
    expect(await blob.text()).not.toMatch(
      /workspace:|file:|node_modules|@tanstack|@base-ui|@stylexjs|react|\.css/,
    );
  }
  const doc = await contents.get("package/openapi.json")!.json();
  expect(doc.openapi).toBe("3.1.0");
  expect(doc.info.version).toBe(result.version);
  const issue = doc.paths["/api/admin/players/{playerId}/credits"].post;
  expect(issue.parameters).toContainEqual(
    expect.objectContaining({
      name: "X-Admin-Context",
      required: true,
      schema: { type: "string", pattern: "^[!-~]+$" },
    }),
  );
  const input = issue.requestBody.content["application/json"].schema.properties;
  expect(input.amount.type).toBe("string");
  expect("1.25").not.toMatch(new RegExp(input.amount.pattern));
  expect("CASE-817").toMatch(new RegExp(input.ticket.pattern));
  expect("two words").not.toMatch(new RegExp(input.ticket.pattern));
  expect(Object.keys(issue.responses)).toEqual(
    expect.arrayContaining(["200", "401", "403", "409", "422"]),
  );
  const original = await Bun.file(contract).text();
  await Bun.write(
    join(api, "src/shared.ts"),
    'import "@takten/server/admin"; throw new Error("evaluated server");',
  );
  for (const [code, message] of [
    ['import "./shared.js";', /contract\.ts.*shared\.ts.*@takten\/server/],
    ['import "./missing.js";', /missing\.ts/],
    ['const wrong: number = "x";', /TS2322/],
    ['const path = "bad"; await import(path);', /Dynamic import/],
  ] as const) {
    await Bun.write(contract, code + "\n" + original);
    const result = await engine("admin", "export", project);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(message);
    expect(result.stderr).not.toContain("evaluated server");
  }
  await Bun.write(
    contract,
    `
    import { HttpApiGroup, HttpApiEndpoint } from "effect/http-api";
    import { ReadOnlyAdminApi } from "@takten/api-client/admin";
    const group = HttpApiGroup.make("unsafe").add(HttpApiEndpoint.get("profile", "/api/admin/profile"));
    export const AdminApi = ReadOnlyAdminApi.add(group);
  `,
  );
  const unprotected = await engine("admin", "export", project);
  expect(unprotected.code).toBe(1);
  expect(unprotected.stderr).toMatch(/unsafe.profile.*AdminAuth/);
  await Bun.write(
    contract,
    `
    import { Schema } from "effect";
    import { HttpApiGroup, HttpApiEndpoint, HttpApiSchema } from "effect/http-api";
    import { AdminAuth, ReadOnlyAdminApi } from "@takten/api-client/admin";
    const notes = HttpApiGroup.make("notes").add(
      HttpApiEndpoint.post("save", "/api/admin/notes", {
        payload: Schema.String.pipe(HttpApiSchema.asText()),
        success: Schema.Boolean,
      }),
    ).middleware(AdminAuth);
    export const AdminApi = ReadOnlyAdminApi.add(notes);
  `,
  );
  const textWrite = await engine("admin", "export", project);
  expect(textWrite.code).toBe(1);
  expect(textWrite.stderr).toMatch(/notes\.save.*application\/json.*text\/plain/);
  expect(await Bun.file(result.path).bytes()).toEqual(previous);
  expect((await readdir(api)).filter((file) => file.startsWith(".export-"))).toEqual([]);

  await Bun.write(
    contract,
    'export { ReadOnlyAdminApi as AdminApi } from "@takten/api-client/admin";',
  );
  await succeed("admin", "export", project);
  const updated = await new Bun.Archive(await Bun.file(result.path).bytes()).files();
  const paths = Object.keys((await updated.get("package/openapi.json")!.json()).paths);
  expect(paths.sort()).toEqual(["/api/admin/players/{playerId}", "/api/admin/session"]);
  expect(await updated.get("package/contract.d.ts")!.text()).not.toContain("WalletGroup");
});

test("a changed source or interrupted export cannot publish a mixed revision", async () => {
  const { project, api, contract } = await apiOnly("interrupted");
  const original = await Bun.file(contract).text();
  const { result } = JSON.parse(await succeed("admin", "export", project, "--json"));
  const before = await Bun.file(result.path).bytes();
  for (const interrupt of [false, true]) {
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
        original + "\nawait fetch(" + JSON.stringify(server.url.href) + ");",
      );
      const child = Bun.spawn([join(import.meta.dir, "../src/main.ts"), "admin", "export"], {
        cwd: project,
        ...PIPES,
      });
      const done = finish(child);
      await Promise.race([
        ready.promise,
        done.then((outcome) => {
          throw new Error(outcome.stderr);
        }),
      ]);
      if (interrupt) child.kill("SIGTERM");
      else {
        await Bun.write(contract, original);
        release.resolve(new Response("ok"));
      }
      const outcome = await done;
      expect(outcome.code).not.toBe(0);
      if (!interrupt) expect(outcome.stderr).toContain("changed during export");
      expect(await Bun.file(result.path).bytes()).toEqual(before);
      expect((await readdir(api)).filter((file) => file.startsWith(".export-"))).toEqual([]);
    } finally {
      release.resolve(new Response("ok"));
      await server.stop(true);
    }
  }
});
