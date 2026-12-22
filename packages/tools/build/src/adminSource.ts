import { existsSync, readFileSync, symlinkSync, mkdirSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import { readContainedFileUtf8, resolveContainedFile } from "@takten/tools-host";
import { Schema } from "effect";

const traverse: typeof _traverse =
  typeof _traverse === "function"
    ? _traverse
    : (_traverse as unknown as { readonly default: typeof _traverse }).default;

const exactVersion = Schema.String.check(
  Schema.isPattern(
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/,
  ),
);
const manifest = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/)),
  version: exactVersion,
  dependencies: Schema.Struct({
    "@takten/api-client": exactVersion,
    effect: exactVersion,
  }),
});

function readApiFile(root: string, file: string) {
  return readContainedFileUtf8(
    resolveContainedFile(root, "admin/api/" + file, {
      exactCase: true,
      rejectHidden: true,
    }).realPath,
  );
}

function packageFolder(name: string, dir: string) {
  const entry = Bun.resolveSync(name, dir);
  let folder = dirname(entry);
  while (!existsSync(join(folder, "package.json"))) {
    const parent = dirname(folder);
    if (parent === folder) throw new Error("Cannot find package.json for " + name);
    folder = parent;
  }
  return folder;
}

// Resolve inside the staged tsconfig, away from the game's @takten/* and Effect path aliases.
export function linkAdminDependencies(
  stage: string,
  dependencies: typeof manifest.Type.dependencies,
) {
  const sdk = packageFolder("@takten/api-client", stage);
  const effect = packageFolder("effect", stage);
  for (const [name, dir] of [
    ["effect", effect],
    ["@takten/api-client", sdk],
  ] as const) {
    const installed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (installed.name !== name || installed.version !== dependencies[name]) {
      throw new Error(name + "@" + dependencies[name] + " required. Run bun install in admin/.");
    }
  }
  // Linked SDK sources and the API must use the same Effect types for portable declaration emit.
  const sdkEffect = packageFolder("effect", sdk);
  if (sdkEffect !== effect && Bun.resolveSync("@takten/api-client", stage).endsWith(".ts")) {
    if (
      JSON.parse(readFileSync(join(sdkEffect, "package.json"), "utf8")).version !==
      dependencies.effect
    ) {
      throw new Error("The admin API and @takten/api-client require different versions of effect");
    }
    mkdirSync(join(stage, "node_modules"));
    symlinkSync(sdkEffect, join(stage, "node_modules/effect"), "junction");
  }
}

function imports(source: string, file: string): string[] {
  const tree = parse(source, {
    sourceFilename: file,
    sourceType: "module",
    plugins: [["typescript", { dts: file.endsWith(".d.ts") }]],
  });
  const specifiers: string[] = [];
  traverse(tree, {
    ImportDeclaration({ node }) {
      specifiers.push(node.source.value);
    },
    ExportNamedDeclaration({ node }) {
      if (node.source) specifiers.push(node.source.value);
    },
    ExportAllDeclaration({ node }) {
      specifiers.push(node.source.value);
    },
    TSImportType({ node }) {
      specifiers.push(node.argument.value);
    },
    TSImportEqualsDeclaration() {
      throw new Error("Use static ESM imports");
    },
    Import() {
      throw new Error("Dynamic import is not portable");
    },
    MetaProperty() {
      throw new Error("Module metadata is not portable");
    },
    ReferencedIdentifier({ node, scope, parent, listKey }) {
      // Babel reports declaration parameters as references without runtime bindings.
      if (parent.type === "TSDeclareFunction" || listKey === "parameters") return;
      if (
        ["require", "Bun", "process", "__dirname", "__filename"].includes(node.name) &&
        !scope.getBinding(node.name)
      ) {
        throw new Error(node.name + " is not available in an admin browser client");
      }
    },
  });
  return specifiers;
}

function isPortable(specifier: string) {
  return (
    specifier === "@takten/api-client/admin" ||
    specifier === "@takten/api-client/web" ||
    /^effect(?:\/(?:http-api(?:\/\w+)?|Schema\w*|Context|Effect|Types|Brand|Option|Either|Result))?$/.test(
      specifier,
    )
  );
}

/** Snapshot only static TS modules reachable from the two reviewed entry points, including type imports. */
export function adminSource(root: string) {
  const files = new Map<string, string>();
  const api = join(root, "admin/api");
  const json = readApiFile(root, "package.json");
  files.set("package.json", json);
  const pkg = Schema.decodeUnknownSync(Schema.fromJsonString(manifest))(json);

  function visit(file: string) {
    if (files.has(file)) return;
    try {
      const code = readApiFile(root, file);
      files.set(file, code);
      for (const specifier of imports(code, file)) {
        if (isPortable(specifier)) continue;
        const target = posix.join(posix.dirname(file), specifier);
        if (
          !/^\.\.?\//.test(specifier) ||
          !target.startsWith("src/") ||
          target.includes("/node_modules/")
        ) {
          throw new Error("Forbidden admin API import " + specifier);
        }
        const relative = target.replace(/\.js$/, ".ts");
        const path = relative.endsWith(".ts")
          ? relative
          : existsSync(join(api, relative + ".ts"))
            ? relative + ".ts"
            : posix.join(relative, "index.ts");
        visit(path);
      }
    } catch (error) {
      throw new Error(file + " → " + (error instanceof Error ? error.message : String(error)), {
        cause: error,
      });
    }
  }
  visit("src/index.ts");
  if (!files.has("src/contract.ts")) throw new Error("src/index.ts must import src/contract.ts");
  return {
    pkg,
    files,
    verify() {
      const current = adminSource(root);
      if (current.files.size !== files.size) {
        throw new Error("admin/api changed during export");
      }
      for (const [file, source] of files) {
        if (current.files.get(file) !== source) {
          throw new Error(file + " changed during export");
        }
      }
    },
  };
}

export function checkAdminOutput(files: ReadonlyMap<string, string>) {
  for (const [file, code] of files) {
    if (!file.endsWith(".ts") && !file.endsWith(".js")) continue;
    for (const specifier of imports(code, file)) {
      if (isPortable(specifier)) continue;
      if (/^\.\.?\//.test(specifier) && file.endsWith(".d.ts")) {
        const path = posix.join(posix.dirname(file), specifier).replace(/\.(?:js|ts)$/, "");
        if (files.has(path + ".d.ts") || files.has(path + "/index.d.ts")) continue;
      }
      throw new Error(file + ": unresolved or non-portable import " + specifier);
    }
  }
}
