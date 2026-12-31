import type { Project, Symbol as TsSymbol } from "typescript/async";
import {
  isBinaryExpression,
  isCallExpression,
  isIdentifier,
  isImportDeclaration,
  isJsxAttribute,
  isJsxOpeningLikeElement,
  isNamespaceImport,
  isPropertyAccessExpression,
  isStringLiteralLikeNode,
  isTypeOnlyImportDeclaration,
  isVariableDeclaration,
  SyntaxKind,
  type CallExpression,
  type Expression,
  type Identifier,
  type JsxOpeningLikeElement,
  type Node,
  type PropertyAccessExpression,
  type SourceFile,
} from "typescript/ast";

const uiTags = new Set(["button", "div", "dialog", "menu", "nav", "section"]);
const reactRoots = new Set(["createRoot", "hydrateRoot"]);
const bridgeAttributes = new Set([
  "aria-live",
  "ariaLive",
  "contenteditable",
  "contentEditable",
  "hidden",
]);

function literal(node: Node | undefined) {
  return node && isStringLiteralLikeNode(node) ? node.text : undefined;
}

function isBridgeAttribute(name: string, value?: string) {
  return (
    bridgeAttributes.has(name) ||
    (name === "role" && (value === "status" || value === "log" || value === "alert"))
  );
}

function hasUiMarkup(node: Expression | undefined) {
  const html = literal(node);
  if (!html) return false;
  let found = false;
  new HTMLRewriter()
    .on([...uiTags].join(","), {
      element(element) {
        if (![...element.attributes].some(([key, value]) => isBridgeAttribute(key, value)))
          found = true;
      },
    })
    .transform(html);
  return found;
}

function reactBindings(source: SourceFile) {
  const names = new Set<string>();
  const functions = new Set<Node>();
  const clients = new Set<Node>();
  function bind(name: Identifier, declarations: Set<Node>) {
    names.add(name.text);
    declarations.add(name.parent);
  }
  for (const module of source.imports) {
    if (literal(module) !== "react-dom/client" || !isImportDeclaration(module.parent)) continue;
    const clause = module.parent.importClause;
    if (!clause || isTypeOnlyImportDeclaration(clause)) continue;
    if (clause.name) bind(clause.name, clients);
    const bindings = clause.namedBindings;
    if (!bindings) continue;
    if (isNamespaceImport(bindings)) bind(bindings.name, clients);
    else {
      for (const spec of bindings.elements) {
        if (spec.isTypeOnly) continue;
        const imported = (spec.propertyName ?? spec.name).text;
        if (imported === "default") bind(spec.name, clients);
        else if (reactRoots.has(imported)) bind(spec.name, functions);
      }
    }
  }
  return { names, functions, clients };
}

function reactReference(callee: Expression) {
  if (isIdentifier(callee)) return callee;
  if (
    isPropertyAccessExpression(callee) &&
    reactRoots.has(callee.name.text) &&
    isIdentifier(callee.expression)
  )
    return callee.expression;
  return undefined;
}

/** Collect candidates in the game's existing source pass. Report one mount per file. */
export function domGameUi({ checker, program }: Project, source: SourceFile) {
  const roots = reactBindings(source);
  const mounts: (CallExpression | PropertyAccessExpression | JsxOpeningLikeElement)[] = [];
  const bridges: Identifier[] = [];
  const measurements: { callee: Expression; element: Identifier }[] = [];
  const containers: { element: Identifier; child: Expression }[] = [];

  function visit(node: Node) {
    if (
      isJsxOpeningLikeElement(node) &&
      isIdentifier(node.tagName) &&
      uiTags.has(node.tagName.text)
    ) {
      const bridge = node.attributes.properties.some(
        (attr) =>
          isJsxAttribute(attr) &&
          isIdentifier(attr.name) &&
          isBridgeAttribute(attr.name.text, literal(attr.initializer)),
      );
      if (!bridge) mounts.push(node);
    }
    if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken) {
      const { left, right } = node;
      if (!isPropertyAccessExpression(left)) return;
      if (left.name.text === "innerHTML" && hasUiMarkup(right)) mounts.push(left);
      if (
        isIdentifier(left.expression) &&
        right.kind !== SyntaxKind.FalseKeyword &&
        isBridgeAttribute(left.name.text, literal(right))
      )
        bridges.push(left.expression);
    }
    if (!isCallExpression(node)) return;
    const callee = node.expression;
    const reference = roots.names.size ? reactReference(callee) : undefined;
    if (reference && roots.names.has(reference.text)) mounts.push(node);
    const [first, second] = node.arguments;
    const method = isPropertyAccessExpression(callee) ? callee.name : callee;
    if (isIdentifier(method) && method.text === "getComputedStyle" && first && isIdentifier(first))
      measurements.push({ callee, element: first });
    if (!isPropertyAccessExpression(callee)) return;
    const name = callee.name.text;
    if (name === "insertAdjacentHTML" && hasUiMarkup(second)) mounts.push(callee);
    if (
      name === "setAttribute" &&
      isIdentifier(callee.expression) &&
      first &&
      isStringLiteralLikeNode(first) &&
      isBridgeAttribute(first.text, literal(second))
    )
      bridges.push(callee.expression);
    if (name === "append" || name === "appendChild") {
      mounts.push(node);
      if (isIdentifier(callee.expression) && first && !second)
        containers.push({ element: callee.expression, child: first });
    }
  }

  async function fromDom(node: Node) {
    const declaration = (await checker.getSymbolAtLocation(node))?.declarations[0];
    return (
      declaration && (await program.getSourceFileMetadataByPath(declaration.path))?.isDefaultLibrary
    );
  }

  async function isControl(argument: Expression, ignored: ReadonlySet<TsSymbol | undefined>) {
    let value = argument;
    if (isIdentifier(value)) {
      const symbol = await checker.getSymbolAtLocation(value);
      if (symbol?.valueDeclaration?.path !== source.path || ignored.has(symbol)) return false;
      const declaration = await symbol.valueDeclaration.resolve();
      if (!declaration || !isVariableDeclaration(declaration) || !declaration.initializer)
        return false;
      value = declaration.initializer;
    }
    if (!isCallExpression(value) || !isPropertyAccessExpression(value.expression)) return false;
    const { expression: receiver, name } = value.expression;
    const tag = value.arguments[0];
    return (
      name.text === "createElement" &&
      uiTags.has(literal(tag)?.toLowerCase() ?? "") &&
      ((isIdentifier(receiver) && receiver.text === "document") ||
        (isPropertyAccessExpression(receiver) && receiver.name.text === "document")) &&
      (await fromDom(receiver))
    );
  }

  async function firstMount() {
    if (!mounts.length) return undefined;
    for (const { callee, element } of measurements) {
      if (await fromDom(callee)) bridges.push(element);
    }
    // A div hosting the canvas can be attached before or after the canvas itself.
    for (const { element, child } of containers) {
      const type = await checker.getTypeAtLocation(child);
      if ((await type.getSymbol())?.name === "HTMLCanvasElement") bridges.push(element);
    }
    const symbols = bridges.length ? await checker.getSymbolAtLocation(bridges) : [];
    const ignored = new Set(
      symbols.filter((symbol) => symbol?.valueDeclaration?.path === source.path),
    );
    for (const mount of mounts) {
      if (isJsxOpeningLikeElement(mount)) return mount;
      if (isPropertyAccessExpression(mount)) {
        if (ignored.size && ignored.has(await checker.getSymbolAtLocation(mount.expression)))
          continue;
        if (await fromDom(mount)) return mount;
        continue;
      }
      const callee = mount.expression;
      const reference = reactReference(callee);
      if (reference) {
        const bindings = isIdentifier(callee) ? roots.functions : roots.clients;
        const symbol = await checker.getSymbolAtLocation(reference);
        for (const declaration of symbol?.declarations ?? []) {
          if (declaration.path !== source.path) continue;
          const node = await declaration.resolve();
          if (node && bindings.has(node)) return mount;
        }
        continue;
      }
      for (const argument of mount.arguments) {
        if ((await isControl(argument, ignored)) && (await fromDom(callee))) return mount;
      }
    }
    return undefined;
  }

  return { visit, firstMount };
}
