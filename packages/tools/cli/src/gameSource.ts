import { resolve } from "node:path";
import { API } from "typescript/async";
import {
  isArrowFunction,
  isFunctionExpression,
  isFunctionDeclaration,
  isMethodDeclaration,
  isPropertyAccessExpression,
  isCallExpression,
  isReturnStatement,
  isBlock,
  isClassDeclaration,
  isIterationStatement,
  isFunctionLike,
  isIdentifier,
  isVariableDeclaration,
  type Node,
  type CallExpression,
} from "typescript/ast";
import { startScreenModuleCandidates } from "@takten/build";
import { problemFile, type Problem, type Project } from "@takten/tools-host";

import { domGameUi } from "./domGameUi";

const callbacks = new Map([
  ["system", 2],
  ["frame", 1],
  ["presentationFrame", 1],
  ["beforeStep", 1],
]);
const iterations = new Set([
  "each",
  "eachWithIndex",
  "forEachSlot",
  "forEach",
  "map",
  "filter",
  "reduce",
  "some",
  "every",
]);
const method = (call: CallExpression) =>
  isPropertyAccessExpression(call.expression) ? call.expression.name.text : undefined;

const excludedDirectory =
  /^(?:dist|scripts|plugins)\/|(?:^|\/)(?:node_modules|\.takten|admin|server|tests?|__tests__)\//;
const excludedFile = /\.(?:d|test|spec|server)\.[cm]?[jt]sx?$/;

function location(game: Pick<Project, "root">, node: Node) {
  const source = node.getSourceFile();
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart());
  return { file: problemFile(game, source.fileName), line: line + 1, column: character + 1 };
}

/** Follow resolved project declarations so aliases, shadowed names and Map.get keep their own meaning. */
export async function gameSourceProblems(game: Project, config: string): Promise<Problem[]> {
  const api = new API();
  try {
    const snapshot = await api.createSnapshot({ openProjects: [config] });
    const project = snapshot.getConfiguredProject(config);
    if (!project) throw new Error("Cannot inspect game source in " + config);
    const { program, checker } = project;
    // The generated game config includes the entry, platform variants and shared imports.
    const root = game.root.replaceAll("\\", "/") + "/";
    const entry = game.entry.replaceAll("\\", "/");
    const local = (file: string) => {
      if (!file.startsWith(root)) return false;
      const path = file.slice(root.length);
      return file === entry || (!excludedDirectory.test(path) && !excludedFile.test(path));
    };
    const hot = new Set<Node>();
    const factories: Node[] = [];
    const problems: Problem[] = [];
    function inspectHotRead(node: Node) {
      if (isIterationStatement(node, false)) hot.add(node);
      if (isCallExpression(node)) {
        const name = method(node);
        const index = name && callbacks.get(name);
        if (typeof index === "number" && node.arguments[index])
          factories.push(node.arguments[index]!);
        if (name && iterations.has(name) && node.arguments[0]) hot.add(node.arguments[0]);
      }
    }
    const files = (await program.getSourceFileNames()).filter(local);
    // The loading screen runs before game plugins and their canvas UI are available.
    const { use } = game.config.startScreen;
    const startScreen =
      use &&
      startScreenModuleCandidates(use)
        .map((candidate) => resolve(game.root, candidate).replaceAll("\\", "/"))
        .find((candidate) => files.some((file) => file === candidate));
    for (const file of files) {
      const source = await program.getSourceFile(file);
      if (!source || source.isDeclarationFile) continue;
      const ui = file === startScreen ? undefined : domGameUi(project, source);
      function scan(node: Node) {
        inspectHotRead(node);
        ui?.visit(node);
        node.forEachChild(scan);
      }
      scan(source);
      const mount = await ui?.firstMount();
      if (mount) {
        problems.push({
          severity: "warning",
          code: "dom-game-ui",
          ...location(game, mount),
          message: "Browser DOM controls are unavailable in WeChat and Douyin Mini Games.",
          fix: "Use Box from @takten/ui and Button from @takten/ui-kit in canvas TSX. Call MCP `ui.guide` or run `takten docs` and open `.takten/docs/game-ui.md`.",
        });
      }
    }
    async function callable(node: Node) {
      if (!isIdentifier(node)) return node;
      const symbol = await checker.getSymbolAtLocation(node);
      const value = await symbol?.valueDeclaration?.resolve();
      return value && isVariableDeclaration(value) ? value.initializer : value;
    }
    function returns(node: Node) {
      if (isFunctionLike(node)) return;
      if (isReturnStatement(node) && node.expression) hot.add(node.expression);
      else node.forEachChild(returns);
    }
    for (const argument of factories) {
      const factory = await callable(argument);
      if (
        !factory ||
        !(
          isFunctionExpression(factory) ||
          isFunctionDeclaration(factory) ||
          isArrowFunction(factory)
        ) ||
        !factory.body
      )
        continue;
      if (isBlock(factory.body)) returns(factory.body);
      else hot.add(factory.body);
    }
    const seen = new Set<Node>();
    function collect(node: Node, calls: CallExpression[]) {
      if (seen.has(node) || isFunctionLike(node)) return;
      seen.add(node);
      if (isCallExpression(node)) calls.push(node);
      node.forEachChild((child) => collect(child, calls));
    }
    for (const candidate of hot) {
      const entry = await callable(candidate);
      if (!entry || !local(entry.getSourceFile().fileName)) continue;
      const body =
        isArrowFunction(entry) ||
        isFunctionExpression(entry) ||
        isFunctionDeclaration(entry) ||
        isMethodDeclaration(entry)
          ? entry.body
          : entry;
      if (!body) continue;
      const calls: CallExpression[] = [];
      collect(body, calls);
      for (const call of calls) {
        const signature = await checker.getResolvedSignature(call);
        const declaration = await signature.declaration?.resolve();
        if (!declaration) continue;
        if (local(declaration.getSourceFile().fileName)) {
          hot.add(declaration);
          continue;
        }
        if (
          !isMethodDeclaration(declaration) ||
          !isClassDeclaration(declaration.parent) ||
          declaration.parent.name?.text !== "World"
        )
          continue;
        if (method(call) === "read" && call.arguments[2]) hot.add(call.arguments[2]);
        if (method(call) !== "get") continue;
        problems.push({
          severity: "warning",
          code: "allocating-world-get",
          ...location(game, call),
          message: "World.get allocates a component snapshot on a repeated path.",
          fix: "Read one field with getField or field, or use a read cursor or query for several fields.",
        });
      }
    }
    return problems;
  } finally {
    await api.close();
  }
}
