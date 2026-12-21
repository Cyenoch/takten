import { parse as babelParse } from "@babel/parser";

const SAFE_IMPORT_META_PROPS = new Set([
  "url",
  "dir",
  "file",
  "path",
  "main",
  "env",
  "hot",
  "dirname",
  "filename",
  "resolve",
  "jest",
]);
const MODULE_SPECIFIERS = new Set(["module", "node:module"]);
const PROCESS_SPECIFIERS = new Set(["process", "node:process"]);
const SAFE_NODE_MODULE_PROPS = new Set(["isBuiltin", "builtinModules"]);
const SAFE_PROCESS_PROPS = new Set([
  "env",
  "argv",
  "cwd",
  "exit",
  "platform",
  "arch",
  "version",
  "versions",
  "pid",
  "ppid",
  "stdout",
  "stderr",
  "stdin",
  "hrtime",
  "nextTick",
  "on",
  "once",
  "off",
  "removeListener",
  "kill",
  "memoryUsage",
  "cpuUsage",
  "uptime",
  "title",
  "emitWarning",
  "execPath",
  "execArgv",
  "chdir",
  "umask",
  "exitCode",
]);
const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "global", "window", "self"]);
const DYNAMIC_LOADER_PROP_NAMES = new Set(["getBuiltinModule", "createRequire", "mainModule"]);

interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof (value as { type: unknown }).type === "string"
  );
}

function unwrapParens(node: unknown): AstNode | null {
  let cur = isAstNode(node) ? node : null;
  while (
    cur !== null &&
    (cur.type === "ParenthesizedExpression" ||
      cur.type === "ChainExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "TSTypeAssertion")
  ) {
    cur = isAstNode(cur.expression) ? cur.expression : null;
  }
  return cur;
}

function unwrapTailExpr(node: unknown): AstNode | null {
  let cur = unwrapParens(node);
  while (cur !== null && cur.type === "SequenceExpression" && Array.isArray(cur.expressions)) {
    const exprs = cur.expressions;
    cur = exprs.length > 0 ? unwrapParens(exprs[exprs.length - 1]) : null;
  }
  return cur;
}

function stringLiteralValue(node: unknown): string | null {
  const cur = unwrapParens(node);
  if (cur === null) return null;
  if (cur.type === "StringLiteral" && typeof cur.value === "string") return cur.value;
  if (
    cur.type === "TemplateLiteral" &&
    Array.isArray(cur.expressions) &&
    cur.expressions.length === 0 &&
    Array.isArray(cur.quasis) &&
    cur.quasis.length === 1 &&
    isAstNode(cur.quasis[0])
  ) {
    const val = cur.quasis[0].value as { cooked?: string | null } | undefined;
    if (typeof val?.cooked === "string") return val.cooked;
  }
  return null;
}

function isImportMetaNode(node: unknown): boolean {
  const cur = unwrapParens(node);
  return (
    cur !== null &&
    cur.type === "MetaProperty" &&
    isAstNode(cur.meta) &&
    cur.meta.type === "Identifier" &&
    cur.meta.name === "import" &&
    isAstNode(cur.property) &&
    cur.property.type === "Identifier" &&
    cur.property.name === "meta"
  );
}

function staticMemberPropName(node: AstNode): string | null {
  if (node.computed === true) {
    return stringLiteralValue(node.property);
  }
  if (isAstNode(node.property) && node.property.type === "Identifier") {
    return typeof node.property.name === "string" ? node.property.name : null;
  }
  return null;
}

function staticObjectKeyName(prop: AstNode): string | null {
  if (prop.computed === true) {
    return stringLiteralValue(prop.key);
  }
  if (!isAstNode(prop.key)) return null;
  if (prop.key.type === "Identifier" && typeof prop.key.name === "string") return prop.key.name;
  if (prop.key.type === "StringLiteral" && typeof prop.key.value === "string") {
    return prop.key.value;
  }
  if (prop.key.type === "NumericLiteral" && typeof prop.key.value === "number") {
    return String(prop.key.value);
  }
  return null;
}

function exportedSpecName(node: unknown): string | null {
  if (!isAstNode(node)) return null;
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (node.type === "StringLiteral" && typeof node.value === "string") return node.value;
  return null;
}

function analyzeRuntimeJsProgram(statements: readonly AstNode[]): {
  readonly specifiers: readonly string[];
  readonly hasNonLiteralDynamicLoad: boolean;
} {
  const extraSpecifiers: string[] = [];
  let hasNonLiteralDynamicLoad = false;
  type BindingKind = "normal" | "global";
  const scopes: Array<Map<string, BindingKind>> = [new Map()];

  const pushScope = (names?: Iterable<string>): void => {
    const scope = new Map<string, BindingKind>();
    if (names) {
      for (const name of names) scope.set(name, "normal");
    }
    scopes.push(scope);
  };
  const popScope = (): void => {
    if (scopes.length > 1) scopes.pop();
  };
  const declareName = (name: string | null | undefined): void => {
    if (name) {
      const top = scopes[scopes.length - 1]!;
      if (!top.has(name)) top.set(name, "normal");
    }
  };
  const resolveBindingKind = (name: string): BindingKind | null => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const kind = scopes[i]!.get(name);
      if (kind !== undefined) return kind;
    }
    return null;
  };
  const setBindingKind = (name: string, kind: BindingKind): void => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i]!.has(name)) {
        scopes[i]!.set(name, kind);
        return;
      }
    }
  };
  const isShadowed = (name: string): boolean => resolveBindingKind(name) !== null;

  const collectPatternNames = (pat: unknown, out: string[]): void => {
    if (!isAstNode(pat)) return;
    switch (pat.type) {
      case "Identifier":
        if (typeof pat.name === "string") out.push(pat.name);
        return;
      case "AssignmentPattern":
        collectPatternNames(pat.left, out);
        return;
      case "RestElement":
        collectPatternNames(pat.argument, out);
        return;
      case "ArrayPattern":
        if (Array.isArray(pat.elements)) {
          for (const el of pat.elements) collectPatternNames(el, out);
        }
        return;
      case "ObjectPattern":
        if (Array.isArray(pat.properties)) {
          for (const p of pat.properties) {
            if (!isAstNode(p)) continue;
            if (p.type === "RestElement") collectPatternNames(p.argument, out);
            else if (p.type === "ObjectProperty") collectPatternNames(p.value, out);
          }
        }
        return;
    }
  };

  const collectBlockHoistedNames = (stmts: readonly unknown[], out: string[]): void => {
    for (const raw of stmts) {
      if (!isAstNode(raw)) continue;
      if (raw.type === "ImportDeclaration" && Array.isArray(raw.specifiers)) {
        for (const spec of raw.specifiers) {
          if (isAstNode(spec) && isAstNode(spec.local) && typeof spec.local.name === "string") {
            out.push(spec.local.name);
          }
        }
      } else if (raw.type === "VariableDeclaration" && Array.isArray(raw.declarations)) {
        for (const d of raw.declarations) {
          if (isAstNode(d)) collectPatternNames(d.id, out);
        }
      } else if (
        (raw.type === "FunctionDeclaration" || raw.type === "ClassDeclaration") &&
        isAstNode(raw.id) &&
        typeof raw.id.name === "string"
      ) {
        out.push(raw.id.name);
      } else if (raw.type === "ExportNamedDeclaration" && isAstNode(raw.declaration)) {
        collectBlockHoistedNames([raw.declaration], out);
      } else if (raw.type === "ExportDefaultDeclaration" && isAstNode(raw.declaration)) {
        collectBlockHoistedNames([raw.declaration], out);
      }
    }
  };

  const safePropsForBuiltinSpecifier = (specifier: string): ReadonlySet<string> | null => {
    if (MODULE_SPECIFIERS.has(specifier)) return SAFE_NODE_MODULE_PROPS;
    if (PROCESS_SPECIFIERS.has(specifier)) return SAFE_PROCESS_PROPS;
    return null;
  };

  const isGlobalObjectExpr = (node: unknown): boolean => {
    const unwrapped = unwrapTailExpr(node);
    if (!unwrapped) return false;
    if (unwrapped.type === "Identifier" && typeof unwrapped.name === "string") {
      const kind = resolveBindingKind(unwrapped.name);
      if (kind === "global") return true;
      if (kind === "normal") return false;
      return GLOBAL_OBJECT_NAMES.has(unwrapped.name);
    }
    if (unwrapped.type === "MemberExpression" || unwrapped.type === "OptionalMemberExpression") {
      const prop = staticMemberPropName(unwrapped);
      return prop !== null && GLOBAL_OBJECT_NAMES.has(prop) && isGlobalObjectExpr(unwrapped.object);
    }
    return false;
  };

  const isProcessObjectExpr = (node: unknown): boolean => {
    const unwrapped = unwrapTailExpr(node);
    if (!unwrapped) return false;
    if (unwrapped.type === "Identifier" && unwrapped.name === "process") {
      return !isShadowed("process");
    }
    if (unwrapped.type === "MemberExpression" || unwrapped.type === "OptionalMemberExpression") {
      return staticMemberPropName(unwrapped) === "process" && isGlobalObjectExpr(unwrapped.object);
    }
    return false;
  };

  const hasLoaderDestructureTarget = (node: unknown): boolean => {
    const cur = unwrapParens(node);
    if (!cur) return false;
    if (cur.type === "ObjectPattern" || cur.type === "ObjectExpression") {
      const props = Array.isArray(cur.properties) ? cur.properties : [];
      return props.some((p) => {
        if (!isAstNode(p) || p.type !== "ObjectProperty") return false;
        const keyName = staticObjectKeyName(p);
        if (keyName !== null && DYNAMIC_LOADER_PROP_NAMES.has(keyName)) return true;
        return hasLoaderDestructureTarget(p.value);
      });
    }
    if (cur.type === "ArrayPattern" || cur.type === "ArrayExpression") {
      const elements = Array.isArray(cur.elements) ? cur.elements : [];
      return elements.some((el) => hasLoaderDestructureTarget(el));
    }
    if (cur.type === "AssignmentPattern" || cur.type === "AssignmentExpression") {
      return hasLoaderDestructureTarget(cur.left);
    }
    return false;
  };

  const builtinFactorySafeProps = (node: unknown): ReadonlySet<string> | null => {
    const cur = unwrapTailExpr(node);
    if (!cur || (cur.type !== "CallExpression" && cur.type !== "OptionalCallExpression")) {
      return null;
    }
    const args = Array.isArray(cur.arguments) ? cur.arguments : [];
    const firstLit = stringLiteralValue(args[0]);
    if (firstLit === null) return null;
    const safeProps = safePropsForBuiltinSpecifier(firstLit);
    if (!safeProps) return null;

    const callee = unwrapParens(cur.callee);
    if (!callee) return null;
    if (callee.type === "Import") return safeProps;
    if (callee.type === "Identifier" && callee.name === "require" && !isShadowed("require")) {
      return safeProps;
    }
    if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
      const prop = staticMemberPropName(callee);
      if (isImportMetaNode(callee.object) && prop === "require") return safeProps;
      if (isProcessObjectExpr(callee.object) && prop === "getBuiltinModule") return safeProps;
    }
    return null;
  };

  const safeDestructurePropsForSource = (node: unknown): ReadonlySet<string> | null => {
    const cur = unwrapTailExpr(node);
    if (!cur) return null;
    if (isImportMetaNode(cur)) return SAFE_IMPORT_META_PROPS;
    if (isProcessObjectExpr(cur)) return SAFE_PROCESS_PROPS;
    return builtinFactorySafeProps(cur);
  };

  const isSafeObjectPattern = (pat: unknown, safeProps: ReadonlySet<string>): boolean => {
    const cur = unwrapParens(pat);
    if (!cur || cur.type !== "ObjectPattern" || !Array.isArray(cur.properties)) return false;
    return cur.properties.every((p) => {
      if (!isAstNode(p) || p.type !== "ObjectProperty") return false;
      const keyName = staticObjectKeyName(p);
      return keyName !== null && safeProps.has(keyName);
    });
  };

  const isSafeObjectExpr = (expr: unknown, safeProps: ReadonlySet<string>): boolean => {
    const cur = unwrapParens(expr);
    if (!cur || (cur.type !== "ObjectExpression" && cur.type !== "ObjectPattern")) return false;
    if (!Array.isArray(cur.properties)) return false;
    return cur.properties.every((p) => {
      if (!isAstNode(p) || p.type !== "ObjectProperty") return false;
      const keyName = staticObjectKeyName(p);
      return keyName !== null && safeProps.has(keyName);
    });
  };

  const isSafeGlobalObjectPattern = (pat: unknown): boolean => {
    const cur = unwrapParens(pat);
    if (!cur || cur.type !== "ObjectPattern" || !Array.isArray(cur.properties)) return false;
    return cur.properties.every((p) => {
      if (!isAstNode(p) || p.type !== "ObjectProperty") return false;
      const keyName = staticObjectKeyName(p);
      if (keyName === null || keyName === "require" || keyName === "eval") return false;
      const rawVal = unwrapParens(p.value);
      const inner = rawVal?.type === "AssignmentPattern" ? rawVal.left : rawVal;
      if (keyName === "process") return isSafeObjectPattern(inner, SAFE_PROCESS_PROPS);
      if (GLOBAL_OBJECT_NAMES.has(keyName)) return isSafeGlobalObjectPattern(inner);
      return true;
    });
  };

  const isSafeGlobalObjectExpr = (expr: unknown): boolean => {
    const cur = unwrapParens(expr);
    if (!cur || (cur.type !== "ObjectExpression" && cur.type !== "ObjectPattern")) return false;
    if (!Array.isArray(cur.properties)) return false;
    return cur.properties.every((p) => {
      if (!isAstNode(p) || p.type !== "ObjectProperty") return false;
      const keyName = staticObjectKeyName(p);
      if (keyName === null || keyName === "require" || keyName === "eval") return false;
      const rawVal = p.shorthand === true ? null : unwrapParens(p.value);
      const target =
        rawVal?.type === "AssignmentPattern" || rawVal?.type === "AssignmentExpression"
          ? rawVal.left
          : rawVal;
      if (keyName === "process") {
        return target !== null && isSafeObjectExpr(target, SAFE_PROCESS_PROPS);
      }
      if (GLOBAL_OBJECT_NAMES.has(keyName)) {
        return target !== null && isSafeGlobalObjectExpr(target);
      }
      return true;
    });
  };

  const visitNonTailSequenceItems = (node: unknown): void => {
    let cur = unwrapParens(node);
    while (cur !== null && cur.type === "SequenceExpression" && Array.isArray(cur.expressions)) {
      for (let i = 0; i < cur.expressions.length - 1; i++) {
        visitExpr(cur.expressions[i]);
      }
      cur =
        cur.expressions.length > 0
          ? unwrapParens(cur.expressions[cur.expressions.length - 1])
          : null;
    }
  };

  const checkDestructurePatternInit = (pat: unknown, init: unknown): void => {
    if (!isAstNode(pat) || !isAstNode(init)) return;
    const safeProps = safeDestructurePropsForSource(init);
    if (safeProps) {
      visitNonTailSequenceItems(init);
      if (!isSafeObjectPattern(pat, safeProps)) {
        hasNonLiteralDynamicLoad = true;
      }
      return;
    }
    if (isGlobalObjectExpr(init)) {
      visitNonTailSequenceItems(init);
      if (pat.type === "ObjectPattern") {
        if (!isSafeGlobalObjectPattern(pat)) {
          hasNonLiteralDynamicLoad = true;
        }
      } else if (pat.type === "Identifier" && typeof pat.name === "string") {
        setBindingKind(pat.name, "global");
      } else {
        visitExpr(init);
      }
      return;
    }
    if (pat.type === "Identifier" && typeof pat.name === "string") {
      setBindingKind(pat.name, "normal");
    }
    visitExpr(init);
  };

  const visitPattern = (pat: unknown): void => {
    if (hasNonLiteralDynamicLoad || !isAstNode(pat)) return;
    switch (pat.type) {
      case "AssignmentPattern":
        visitPattern(pat.left);
        checkDestructurePatternInit(pat.left, pat.right);
        return;
      case "RestElement":
        visitPattern(pat.argument);
        return;
      case "ArrayPattern":
        if (Array.isArray(pat.elements)) {
          for (const el of pat.elements) visitPattern(el);
        }
        return;
      case "ObjectPattern":
        if (Array.isArray(pat.properties)) {
          for (const p of pat.properties) {
            if (!isAstNode(p)) continue;
            if (p.type === "RestElement") {
              visitPattern(p.argument);
              continue;
            }
            if (p.type === "ObjectProperty") {
              if (p.computed === true && stringLiteralValue(p.key) === null) {
                visitExpr(p.key);
              }
              const keyName = staticObjectKeyName(p);
              if (keyName !== null && DYNAMIC_LOADER_PROP_NAMES.has(keyName)) {
                hasNonLiteralDynamicLoad = true;
                return;
              }
              visitPattern(p.value);
            }
          }
        }
        return;
    }
  };

  const visitFunctionLike = (params: readonly unknown[], body: unknown): void => {
    const names: string[] = [];
    for (const p of params) collectPatternNames(p, names);
    pushScope(names);
    for (const p of params) visitPattern(p);
    if (isAstNode(body)) {
      if (body.type === "BlockStatement") visitStmt(body);
      else visitExpr(body);
    }
    popScope();
  };

  const visitClassBody = (bodyNode: unknown): void => {
    if (!isAstNode(bodyNode) || !Array.isArray(bodyNode.body)) return;
    for (const el of bodyNode.body) {
      if (!isAstNode(el)) continue;
      if (el.type === "StaticBlock") {
        const hoisted: string[] = [];
        const stmts = Array.isArray(el.body) ? el.body : [];
        collectBlockHoistedNames(stmts, hoisted);
        pushScope(hoisted);
        for (const s of stmts) visitStmt(s);
        popScope();
        continue;
      }
      if (el.computed === true && isAstNode(el.key)) {
        visitExpr(el.key);
      }
      if (isAstNode(el.value)) {
        visitExpr(el.value);
      }
      if (Array.isArray(el.params) && isAstNode(el.body)) {
        visitFunctionLike(el.params, el.body);
      }
    }
  };

  const visitExpr = (raw: unknown): void => {
    if (hasNonLiteralDynamicLoad) return;
    const expr = unwrapParens(raw);
    if (!expr) return;

    switch (expr.type) {
      case "StringLiteral":
      case "NumericLiteral":
      case "BigIntLiteral":
      case "BooleanLiteral":
      case "NullLiteral":
      case "RegExpLiteral":
      case "ThisExpression":
      case "Super":
      case "PrivateName":
        return;
      case "Import":
        hasNonLiteralDynamicLoad = true;
        return;
      case "MetaProperty":
        if (isImportMetaNode(expr)) {
          // Bare `import.meta` escaping as a value (not direct member access or safe destructure).
          hasNonLiteralDynamicLoad = true;
        }
        return;
      case "Identifier":
        if (
          typeof expr.name === "string" &&
          (expr.name === "require" ||
            expr.name === "eval" ||
            expr.name === "createRequire" ||
            expr.name === "process") &&
          !isShadowed(expr.name)
        ) {
          hasNonLiteralDynamicLoad = true;
        }
        return;
      case "UnaryExpression": {
        if (expr.operator === "typeof") {
          const operand = unwrapParens(expr.argument);
          if (!operand) return;
          if (
            (operand.type === "Identifier" &&
              (operand.name === "require" || operand.name === "eval")) ||
            isProcessObjectExpr(operand) ||
            isGlobalObjectExpr(operand)
          ) {
            return;
          }
          if (operand.type === "MemberExpression" || operand.type === "OptionalMemberExpression") {
            const prop = staticMemberPropName(operand);
            if (
              (isImportMetaNode(operand.object) && prop === "require") ||
              (prop !== null &&
                (isProcessObjectExpr(operand.object) || isGlobalObjectExpr(operand.object)))
            ) {
              return;
            }
            if (prop !== null && DYNAMIC_LOADER_PROP_NAMES.has(prop)) {
              visitExpr(operand.object);
              return;
            }
          }
          visitExpr(operand);
          return;
        }
        visitExpr(expr.argument);
        return;
      }
      case "MemberExpression":
      case "OptionalMemberExpression": {
        const prop = staticMemberPropName(expr);
        if (expr.computed === true && stringLiteralValue(expr.property) === null) {
          visitExpr(expr.property);
        }
        if (isImportMetaNode(expr.object)) {
          if (prop === null || !SAFE_IMPORT_META_PROPS.has(prop)) {
            hasNonLiteralDynamicLoad = true;
          }
          return;
        }
        if (isProcessObjectExpr(expr.object)) {
          visitNonTailSequenceItems(expr.object);
          if (prop === null || !SAFE_PROCESS_PROPS.has(prop)) {
            hasNonLiteralDynamicLoad = true;
          }
          return;
        }
        if (isGlobalObjectExpr(expr.object)) {
          visitNonTailSequenceItems(expr.object);
          if (
            prop === null ||
            prop === "require" ||
            prop === "eval" ||
            prop === "process" ||
            GLOBAL_OBJECT_NAMES.has(prop) ||
            DYNAMIC_LOADER_PROP_NAMES.has(prop)
          ) {
            hasNonLiteralDynamicLoad = true;
          }
          return;
        }
        const obj = unwrapParens(expr.object);
        if (
          obj?.type === "Identifier" &&
          obj.name === "module" &&
          !isShadowed("module") &&
          (prop === null || prop === "require" || prop === "constructor")
        ) {
          hasNonLiteralDynamicLoad = true;
          return;
        }
        if (prop !== null && DYNAMIC_LOADER_PROP_NAMES.has(prop)) {
          hasNonLiteralDynamicLoad = true;
          return;
        }
        visitExpr(expr.object);
        return;
      }
      case "CallExpression":
      case "OptionalCallExpression": {
        const callee = unwrapParens(expr.callee);
        const args = Array.isArray(expr.arguments) ? expr.arguments : [];
        if (!callee) return;
        if (callee.type === "Import") {
          const firstLit = stringLiteralValue(args[0]);
          if (args.length >= 1 && firstLit !== null) {
            extraSpecifiers.push(firstLit);
            if (safePropsForBuiltinSpecifier(firstLit) !== null) {
              hasNonLiteralDynamicLoad = true;
              return;
            }
            for (let i = 1; i < args.length; i++) visitExpr(args[i]);
            return;
          }
          hasNonLiteralDynamicLoad = true;
          return;
        }
        if (
          (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") &&
          isImportMetaNode(callee.object)
        ) {
          const prop = staticMemberPropName(callee);
          if (prop === "require") {
            const firstLit = stringLiteralValue(args[0]);
            if (args.length === 1 && firstLit !== null) {
              extraSpecifiers.push(firstLit);
              if (safePropsForBuiltinSpecifier(firstLit) !== null) {
                hasNonLiteralDynamicLoad = true;
              }
              return;
            }
            hasNonLiteralDynamicLoad = true;
            return;
          }
          if (prop !== null && SAFE_IMPORT_META_PROPS.has(prop)) {
            for (const a of args) visitExpr(a);
            return;
          }
          hasNonLiteralDynamicLoad = true;
          return;
        }
        if (callee.type === "Identifier" && callee.name === "require" && !isShadowed("require")) {
          const firstLit = stringLiteralValue(args[0]);
          if (args.length === 1 && firstLit !== null) {
            if (safePropsForBuiltinSpecifier(firstLit) !== null) {
              hasNonLiteralDynamicLoad = true;
            }
            return;
          }
          hasNonLiteralDynamicLoad = true;
          return;
        }
        if (
          (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") &&
          isProcessObjectExpr(callee.object) &&
          staticMemberPropName(callee) === "getBuiltinModule"
        ) {
          const firstLit = stringLiteralValue(args[0]);
          if (
            args.length === 1 &&
            firstLit !== null &&
            safePropsForBuiltinSpecifier(firstLit) === null
          ) {
            return;
          }
          hasNonLiteralDynamicLoad = true;
          return;
        }
        const unwrappedCallee = unwrapTailExpr(callee);
        if (
          unwrappedCallee &&
          (unwrappedCallee.type === "MemberExpression" ||
            unwrappedCallee.type === "OptionalMemberExpression") &&
          isAstNode(unwrappedCallee.object) &&
          unwrapParens(unwrappedCallee.object)?.type === "Identifier" &&
          unwrapParens(unwrappedCallee.object)?.name === "Reflect" &&
          !isShadowed("Reflect") &&
          staticMemberPropName(unwrappedCallee) === "get" &&
          args.length >= 1 &&
          isGlobalObjectExpr(args[0])
        ) {
          visitNonTailSequenceItems(callee);
          visitNonTailSequenceItems(args[0]);
          const keyName = stringLiteralValue(args[1]);
          if (
            keyName === null ||
            keyName === "process" ||
            keyName === "require" ||
            keyName === "eval" ||
            GLOBAL_OBJECT_NAMES.has(keyName) ||
            DYNAMIC_LOADER_PROP_NAMES.has(keyName)
          ) {
            hasNonLiteralDynamicLoad = true;
            return;
          }
          for (let i = 1; i < args.length; i++) visitExpr(args[i]);
          return;
        }
        if (
          callee.type === "Identifier" &&
          (callee.name === "eval" || callee.name === "createRequire") &&
          !isShadowed(callee.name)
        ) {
          hasNonLiteralDynamicLoad = true;
          return;
        }
        visitExpr(callee);
        for (const a of args) visitExpr(a);
        return;
      }
      case "NewExpression":
        visitExpr(expr.callee);
        if (Array.isArray(expr.arguments)) {
          for (const a of expr.arguments) visitExpr(a);
        }
        return;
      case "AssignmentExpression": {
        const left = unwrapParens(expr.left);
        const right = unwrapParens(expr.right);
        if (!left || !right) return;
        if (hasLoaderDestructureTarget(left)) {
          hasNonLiteralDynamicLoad = true;
          return;
        }
        const safeProps = safeDestructurePropsForSource(right);
        if (safeProps) {
          visitNonTailSequenceItems(right);
          if (!isSafeObjectExpr(left, safeProps)) {
            hasNonLiteralDynamicLoad = true;
            return;
          }
          visitAssignmentTarget(left);
          return;
        }
        if (isGlobalObjectExpr(right)) {
          visitNonTailSequenceItems(right);
          if (left.type === "ObjectPattern" || left.type === "ObjectExpression") {
            if (!isSafeGlobalObjectExpr(left)) {
              hasNonLiteralDynamicLoad = true;
              return;
            }
            visitAssignmentTarget(left);
            return;
          }
          if (left.type === "Identifier" && typeof left.name === "string") {
            setBindingKind(left.name, "global");
            visitExpr(left);
            return;
          }
        }
        if (
          left.type === "Identifier" &&
          typeof left.name === "string" &&
          resolveBindingKind(left.name) === "global"
        ) {
          setBindingKind(left.name, "normal");
        }
        visitAssignmentTarget(left);
        visitExpr(right);
        return;
      }
      case "SequenceExpression":
        if (Array.isArray(expr.expressions)) {
          for (const item of expr.expressions) visitExpr(item);
        }
        return;
      case "ArrayExpression":
        if (Array.isArray(expr.elements)) {
          for (const el of expr.elements) visitExpr(el);
        }
        return;
      case "SpreadElement":
        visitExpr(expr.argument);
        return;
      case "ObjectExpression":
        if (Array.isArray(expr.properties)) {
          for (const p of expr.properties) {
            if (!isAstNode(p)) continue;
            if (p.type === "SpreadElement") {
              visitExpr(p.argument);
            } else if (p.type === "ObjectProperty") {
              if (p.computed === true && stringLiteralValue(p.key) === null) {
                visitExpr(p.key);
              }
              visitExpr(p.value);
            } else if (p.type === "ObjectMethod") {
              if (p.computed === true && stringLiteralValue(p.key) === null) {
                visitExpr(p.key);
              }
              if (Array.isArray(p.params)) {
                visitFunctionLike(p.params, p.body);
              }
            }
          }
        }
        return;
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        if (Array.isArray(expr.params)) {
          visitFunctionLike(expr.params, expr.body);
        }
        return;
      case "ClassExpression":
        if (isAstNode(expr.superClass)) visitExpr(expr.superClass);
        visitClassBody(expr.body);
        return;
      case "UpdateExpression":
      case "AwaitExpression":
      case "YieldExpression":
        visitExpr(expr.argument);
        return;
      case "BinaryExpression":
      case "LogicalExpression":
        visitExpr(expr.left);
        visitExpr(expr.right);
        return;
      case "ConditionalExpression":
        visitExpr(expr.test);
        visitExpr(expr.consequent);
        visitExpr(expr.alternate);
        return;
      case "TemplateLiteral":
        if (Array.isArray(expr.expressions)) {
          for (const item of expr.expressions) visitExpr(item);
        }
        return;
      case "TaggedTemplateExpression":
        visitExpr(expr.tag);
        visitExpr(expr.quasi);
        return;
      case "JSXElement":
        if (isAstNode(expr.openingElement)) {
          if (Array.isArray(expr.openingElement.attributes)) {
            for (const attr of expr.openingElement.attributes) {
              if (!isAstNode(attr)) continue;
              if (attr.type === "JSXSpreadAttribute") visitExpr(attr.argument);
              else if (attr.type === "JSXAttribute" && isAstNode(attr.value)) {
                visitExpr(attr.value);
              }
            }
          }
        }
        if (Array.isArray(expr.children)) {
          for (const child of expr.children) visitExpr(child);
        }
        return;
      case "JSXFragment":
        if (Array.isArray(expr.children)) {
          for (const child of expr.children) visitExpr(child);
        }
        return;
      case "JSXExpressionContainer":
        visitExpr(expr.expression);
        return;
      case "JSXSpreadChild":
        visitExpr(expr.expression);
        return;
    }
  };

  const visitAssignmentTarget = (target: AstNode): void => {
    if (
      target.type === "ObjectPattern" ||
      target.type === "ArrayPattern" ||
      target.type === "AssignmentPattern" ||
      target.type === "RestElement"
    ) {
      visitPattern(target);
      return;
    }
    visitExpr(target);
  };

  const visitStmt = (raw: unknown): void => {
    if (hasNonLiteralDynamicLoad || !isAstNode(raw)) return;
    switch (raw.type) {
      case "EmptyStatement":
      case "BreakStatement":
      case "ContinueStatement":
      case "DebuggerStatement":
        return;
      case "ImportDeclaration": {
        const specifiers = Array.isArray(raw.specifiers) ? raw.specifiers : [];
        let hasDefaultOrNamespace = false;
        const importedNames: string[] = [];
        for (const spec of specifiers) {
          if (!isAstNode(spec)) continue;
          const localName =
            isAstNode(spec.local) && typeof spec.local.name === "string" ? spec.local.name : null;
          declareName(localName);
          if (spec.type === "ImportDefaultSpecifier" || spec.type === "ImportNamespaceSpecifier") {
            hasDefaultOrNamespace = true;
          } else if (spec.type === "ImportSpecifier") {
            const impName = exportedSpecName(spec.imported);
            if (impName !== null) importedNames.push(impName);
          }
        }
        const source =
          isAstNode(raw.source) && typeof raw.source.value === "string" ? raw.source.value : "";
        const safeProps = safePropsForBuiltinSpecifier(source);
        if (
          safeProps &&
          (hasDefaultOrNamespace || importedNames.some((name) => !safeProps.has(name)))
        ) {
          hasNonLiteralDynamicLoad = true;
        }
        return;
      }
      case "ExportAllDeclaration": {
        const source =
          isAstNode(raw.source) && typeof raw.source.value === "string" ? raw.source.value : "";
        if (safePropsForBuiltinSpecifier(source) !== null) {
          hasNonLiteralDynamicLoad = true;
        }
        return;
      }
      case "ExportNamedDeclaration": {
        if (isAstNode(raw.source) && typeof raw.source.value === "string") {
          const safeProps = safePropsForBuiltinSpecifier(raw.source.value);
          if (safeProps) {
            const specifiers = Array.isArray(raw.specifiers) ? raw.specifiers : [];
            const unsafe = specifiers.some((spec) => {
              if (!isAstNode(spec)) return false;
              if (spec.type === "ExportNamespaceSpecifier") return true;
              if (spec.type === "ExportSpecifier") {
                const imported = exportedSpecName(spec.local);
                return imported === null || !safeProps.has(imported);
              }
              return false;
            });
            if (unsafe) hasNonLiteralDynamicLoad = true;
          }
          return;
        }
        if (isAstNode(raw.declaration)) visitStmt(raw.declaration);
        return;
      }
      case "ExportDefaultDeclaration":
        if (isAstNode(raw.declaration)) {
          if (
            raw.declaration.type === "FunctionDeclaration" ||
            raw.declaration.type === "ClassDeclaration"
          ) {
            visitStmt(raw.declaration);
          } else {
            visitExpr(raw.declaration);
          }
        }
        return;
      case "BlockStatement": {
        const body = Array.isArray(raw.body) ? raw.body : [];
        const hoisted: string[] = [];
        collectBlockHoistedNames(body, hoisted);
        pushScope(hoisted);
        for (const s of body) visitStmt(s);
        popScope();
        return;
      }
      case "VariableDeclaration":
        if (Array.isArray(raw.declarations)) {
          for (const decl of raw.declarations) {
            if (!isAstNode(decl)) continue;
            const bound: string[] = [];
            collectPatternNames(decl.id, bound);
            for (const name of bound) declareName(name);
            visitPattern(decl.id);
            if (isAstNode(decl.init)) {
              checkDestructurePatternInit(decl.id, decl.init);
            }
          }
        }
        return;
      case "FunctionDeclaration":
        if (isAstNode(raw.id) && typeof raw.id.name === "string") declareName(raw.id.name);
        if (Array.isArray(raw.params)) visitFunctionLike(raw.params, raw.body);
        return;
      case "ClassDeclaration":
        if (isAstNode(raw.id) && typeof raw.id.name === "string") declareName(raw.id.name);
        if (isAstNode(raw.superClass)) visitExpr(raw.superClass);
        visitClassBody(raw.body);
        return;
      case "ForStatement": {
        const names: string[] = [];
        if (isAstNode(raw.init) && raw.init.type === "VariableDeclaration") {
          collectBlockHoistedNames([raw.init], names);
        }
        pushScope(names);
        if (isAstNode(raw.init)) {
          if (raw.init.type === "VariableDeclaration") visitStmt(raw.init);
          else visitExpr(raw.init);
        }
        visitExpr(raw.test);
        visitExpr(raw.update);
        visitStmt(raw.body);
        popScope();
        return;
      }
      case "ForInStatement":
      case "ForOfStatement": {
        const names: string[] = [];
        if (isAstNode(raw.left) && raw.left.type === "VariableDeclaration") {
          collectBlockHoistedNames([raw.left], names);
        }
        pushScope(names);
        if (isAstNode(raw.left)) {
          if (raw.left.type === "VariableDeclaration") visitStmt(raw.left);
          else visitAssignmentTarget(raw.left);
        }
        visitExpr(raw.right);
        visitStmt(raw.body);
        popScope();
        return;
      }
      case "IfStatement":
        visitExpr(raw.test);
        visitStmt(raw.consequent);
        visitStmt(raw.alternate);
        return;
      case "WhileStatement":
      case "DoWhileStatement":
        visitExpr(raw.test);
        visitStmt(raw.body);
        return;
      case "SwitchStatement":
        visitExpr(raw.discriminant);
        if (Array.isArray(raw.cases)) {
          for (const c of raw.cases) {
            if (!isAstNode(c)) continue;
            visitExpr(c.test);
            const consequent = Array.isArray(c.consequent) ? c.consequent : [];
            const hoisted: string[] = [];
            collectBlockHoistedNames(consequent, hoisted);
            pushScope(hoisted);
            for (const s of consequent) visitStmt(s);
            popScope();
          }
        }
        return;
      case "TryStatement":
        visitStmt(raw.block);
        if (isAstNode(raw.handler)) {
          const names: string[] = [];
          if (isAstNode(raw.handler.param)) collectPatternNames(raw.handler.param, names);
          pushScope(names);
          if (isAstNode(raw.handler.param)) visitPattern(raw.handler.param);
          visitStmt(raw.handler.body);
          popScope();
        }
        visitStmt(raw.finalizer);
        return;
      case "ReturnStatement":
      case "ThrowStatement":
        visitExpr(raw.argument);
        return;
      case "LabeledStatement":
        visitStmt(raw.body);
        return;
      case "WithStatement":
        visitExpr(raw.object);
        visitStmt(raw.body);
        return;
      case "ExpressionStatement":
        visitExpr(raw.expression);
        return;
    }
  };

  const topHoisted: string[] = [];
  collectBlockHoistedNames(statements, topHoisted);
  for (const name of topHoisted) declareName(name);
  for (const stmt of statements) visitStmt(stmt);

  return { specifiers: extraSpecifiers, hasNonLiteralDynamicLoad };
}

type TranspilerLoader = "ts" | "tsx" | "js" | "jsx";

const transpilerCache = new Map<TranspilerLoader, InstanceType<typeof Bun.Transpiler>>();

function getRuntimeImportTranspiler(loader: TranspilerLoader): InstanceType<typeof Bun.Transpiler> {
  let cached = transpilerCache.get(loader);
  if (!cached) {
    cached = new Bun.Transpiler({
      loader,
      deadCodeElimination: false,
      trimUnusedImports: false,
    });
    transpilerCache.set(loader, cached);
  }
  return cached;
}

function transpilerLoaderForFile(filePath: string): TranspilerLoader {
  if (filePath.endsWith(".tsx")) return "tsx";
  if (filePath.endsWith(".jsx")) return "jsx";
  if (/\.[cm]?ts$/.test(filePath)) return "ts";
  return "js";
}

/**
 * Parses a TS/TSX/JS/JSX module with Bun's AST transpiler (erasing TypeScript syntax at true AST
 * boundaries), then parses and walks the runtime JavaScript via `@babel/parser` to resolve direct
 * loader calls (`import`, `require`, `import.meta.require`) and fail closed on indirect or unproven
 * loaders (`import.meta` escapes, `module` / `node:module` `createRequire` factories, global
 * `require`, dynamic `import`, indirect `eval` / `Function`).
 */
export function extractRuntimeImportSpecifiers(
  text: string,
  filePath: string,
): {
  readonly specifiers: readonly string[];
  readonly hasNonLiteralDynamicLoad: boolean;
} {
  const loader = transpilerLoaderForFile(filePath);
  const parseAndTransform = (
    targetLoader: TranspilerLoader,
  ): { readonly transformedJs: string; readonly specifiers: readonly string[] } => {
    const transpiler = getRuntimeImportTranspiler(targetLoader);
    const transformedJs = transpiler.transformSync(text);
    const specifiers = transpiler.scanImports(transformedJs).map((imp) => imp.path);
    return { transformedJs, specifiers };
  };

  let parsed: { readonly transformedJs: string; readonly specifiers: readonly string[] };
  try {
    parsed = parseAndTransform(loader);
  } catch {
    if (loader === "js") {
      try {
        parsed = parseAndTransform("jsx");
      } catch {
        return { specifiers: [], hasNonLiteralDynamicLoad: true };
      }
    } else {
      return { specifiers: [], hasNonLiteralDynamicLoad: true };
    }
  }

  let statements: readonly AstNode[];
  try {
    const file = babelParse(parsed.transformedJs, {
      sourceType: "unambiguous",
      plugins: ["jsx", "typescript"],
    });
    statements = file.program.body as unknown as readonly AstNode[];
  } catch {
    return { specifiers: parsed.specifiers, hasNonLiteralDynamicLoad: true };
  }

  const analyzed = analyzeRuntimeJsProgram(statements);
  return {
    specifiers: [...new Set([...parsed.specifiers, ...analyzed.specifiers])],
    hasNonLiteralDynamicLoad: analyzed.hasNonLiteralDynamicLoad,
  };
}
