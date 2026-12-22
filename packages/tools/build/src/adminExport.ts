import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { validateApiContract } from "@takten/api-client";
import { AdminAuth } from "@takten/api-client/admin";
import { Effect } from "effect";
import { HttpApi, OpenApi } from "effect/http-api";

import { adminSource, checkAdminOutput, linkAdminDependencies } from "./adminSource";
import { runCancellablePromise } from "./output";

type Source = ReturnType<typeof adminSource>;

function failure(cause: unknown) {
  return new Error(
    "[admin export] admin/api: " + (cause instanceof Error ? cause.message : String(cause)),
    { cause },
  );
}

const command = (cwd: string, ...args: string[]) =>
  runCancellablePromise(async (signal) => {
    const child = Bun.spawn([process.execPath, ...args], {
      cwd,
      signal,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(args.join(" ") + " failed\n" + err + out);
  }, failure);

// Bun checks the entry's reachable graph. Keep this assertion private to the staged source.
const checkContract = `
declare namespace TaktenExportCheck {
  type Api = typeof import("./contract.js").AdminApi;
  type Endpoints = import("effect/http-api").HttpApiGroup.Endpoints<Api["groups"][keyof Api["groups"]]>;
  type Closed<Services extends never> = Services;
  type PortableCodecs = Closed<
    import("effect/http-api").HttpApiEndpoint.ServerServices<Endpoints> |
    import("effect/http-api").HttpApiEndpoint.ClientServices<Endpoints>
  >;
  type SDK<T extends import("@takten/api-client/web").AdminSdk<Api>> = T;
  type PublicClient = SDK<typeof import("./index.js")>;
}
`;

function stageSources(stage: string, { pkg, files }: Source) {
  for (const [file, source] of files) {
    if (file === "package.json") continue;
    const path = join(stage, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file === "src/index.ts" ? source + checkContract : source);
  }
  writeFileSync(join(stage, "package.json"), JSON.stringify({ ...pkg, type: "module" }));
  writeFileSync(
    join(stage, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        lib: ["ESNext", "DOM", "DOM.Iterable"],
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        types: [],
        skipLibCheck: true,
        verbatimModuleSyntax: true,
      },
      include: ["src"],
    }),
  );
  linkAdminDependencies(stage, pkg.dependencies);
}

function openApi(api: HttpApi.Top, pkg: Source["pkg"]) {
  const spec = OpenApi.fromApi(api);
  spec.info.title = pkg.name;
  spec.info.version = pkg.version;
  spec.components.securitySchemes.AdminSession = {
    type: "apiKey",
    in: "cookie",
    name: "admin_session",
    description: "The host chooses the operator session cookie name. admin_session is an example.",
  };
  HttpApi.reflect(api, {
    onGroup() {},
    onEndpoint({ group, endpoint, middleware, successes, errors }) {
      const operation = group.identifier + "." + endpoint.identifier;
      if (
        !endpoint.path.startsWith("/api/admin/") ||
        !Array.from(middleware).some((key) => key.key === AdminAuth.key)
      ) {
        throw new Error(operation + " must use /api/admin/ and AdminAuth");
      }
      const path = endpoint.path.replace(/:([\w]+)/g, "{$1}");
      const method = endpoint.method.toLowerCase() as OpenApi.OpenAPISpecMethodName;
      const op = spec.paths[path]?.[method];
      if (!op || [...successes.keys(), ...errors.keys()].some((status) => !op.responses[status])) {
        throw new Error(operation + " is missing from OpenAPI or has incomplete responses");
      }
      op.security = [{ AdminSession: [] }];
      if (operation !== "session.get") {
        op.parameters.push({
          in: "header",
          name: "X-Admin-Context",
          required: true,
          schema: { type: "string", pattern: "^[!-~]+$" },
        });
      }
    },
  });
  return spec;
}

async function preparePackage(stage: string, source: Source, document: OpenApi.OpenAPISpec) {
  const { name, version, dependencies } = source.pkg;
  const output = join(stage, "package");
  const files = new Map<string, string>();
  for (const path of new Bun.Glob("**/*.d.ts").scanSync({ cwd: join(stage, "lib") })) {
    files.set(path, await Bun.file(join(stage, "lib", path)).text());
  }
  if (!files.has("index.d.ts")) throw new Error("No declaration emitted for src/index.ts");
  files.set("index.js", await Bun.file(join(stage, "lib/index.js")).text());
  checkAdminOutput(files);
  files.set("openapi.json", JSON.stringify(document, null, 2) + "\n");
  files.set(
    "package.json",
    JSON.stringify(
      {
        name,
        version,
        type: "module",
        main: "./index.js",
        types: "./index.d.ts",
        exports: {
          ".": { types: "./index.d.ts", default: "./index.js" },
          "./openapi.json": "./openapi.json",
        },
        dependencies,
        files: [...files.keys()],
      },
      null,
      2,
    ) + "\n",
  );
  for (const [path, code] of files) await Bun.write(join(output, path), code);
  return files;
}

async function verifyArchive(path: string, files: Map<string, string>) {
  const contents = await new Bun.Archive(await Bun.file(path).bytes()).files();
  if (contents.size !== files.size) throw new Error("Unexpected package contents");
  for (const [file, code] of files) {
    if ((await contents.get("package/" + file)?.text()) !== code)
      throw new Error("Missing or changed package file: " + file);
  }
}

function commit(root: string, staged: string, source: Source) {
  const { name, version } = source.pkg;
  const output = join(root, "dist/admin-api");
  for (const dir of [dirname(output), output]) {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (!entry) mkdirSync(dir);
    else if (!entry.isDirectory()) throw new Error("Expected a directory at " + dir);
  }
  const path = join(output, name.replace(/^@/, "").replace("/", "-") + "-" + version + ".tgz");
  source.verify();
  renameSync(staged, path);
  return { name, version, path };
}

export const exportAdminApi = Effect.fn("Build.exportAdminApi")(function* (root: string) {
  if (!Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
    return yield* Effect.fail(
      new Error(`[admin export] bun build --library requires Bun >=1.5.0. Found ${Bun.version}.`),
    );
  }
  const source = yield* Effect.try({ try: () => adminSource(root), catch: failure });
  const stage = yield* Effect.acquireRelease(
    Effect.try({ try: () => mkdtempSync(join(root, "admin/api/.export-")), catch: failure }),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  );
  yield* Effect.try({ try: () => stageSources(stage, source), catch: failure });
  yield* command(stage, "build", "--library", "./src/index.ts", "--outdir", "lib");
  const api: unknown = yield* Effect.tryPromise({
    try: async () => {
      await Bun.build({ entrypoints: [join(stage, "src/index.ts")], target: "browser" });
      const contract = await import(pathToFileURL(join(stage, "src/contract.ts")).href);
      return contract.AdminApi;
    },
    catch: failure,
  });
  if (!HttpApi.isHttpApi(api))
    return yield* Effect.fail(failure("src/contract.ts must export an HttpApi named AdminApi"));
  yield* validateApiContract(api).pipe(Effect.mapError(failure));
  const files = yield* runCancellablePromise(
    async () => preparePackage(stage, source, openApi(api, source.pkg)),
    failure,
  );
  const staged = join(stage, "api.tgz");
  yield* command(join(stage, "package"), "pm", "pack", "--ignore-scripts", "--filename", staged);
  yield* Effect.tryPromise({ try: () => verifyArchive(staged, files), catch: failure });
  return yield* Effect.try({ try: () => commit(root, staged, source), catch: failure });
}, Effect.scoped);
