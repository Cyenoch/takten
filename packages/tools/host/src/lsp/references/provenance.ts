import type {
  TsApiModules,
  TsChecker,
  TsExpression,
  TsNode,
  TsNodeHandle,
  TsSourceFile,
  TsSymbol,
  TsType,
} from "../tsApi";
import {
  MAX_EXPANSION,
  collectFiniteStringsFromType,
  isConstTypeNode,
  isInTypePosition,
  stripDisplayAssertions,
  unwrapOuterParensAndSatisfies,
  type CheckerState,
  type ProvenanceResult,
} from "./constants";
import type { TypeClassifiers } from "./typeClassifiers";

export interface ProvenanceEnv {
  readonly tsApi: TsApiModules;
  readonly toDisplayPath: (fsPath: string) => string | null;
  readonly getCheckerState: (checker: TsChecker) => CheckerState;
  readonly classifiers: TypeClassifiers;
}

export type ProvenanceProver = ReturnType<typeof createProvenanceProver>;

export function createProvenanceProver(env: ProvenanceEnv) {
  const { tsApi, toDisplayPath, getCheckerState, classifiers } = env;
  const { ast, async: asyncApi } = tsApi;
  const { followAlias } = classifiers;

  const resolveConstDeclaration = async (
    checker: TsChecker,
    symbol: TsSymbol,
  ): Promise<TsNode | null> => {
    const target = await followAlias(checker, symbol);
    if (!target) return null;
    const handles: readonly TsNodeHandle[] = target.valueDeclaration
      ? [target.valueDeclaration]
      : target.declarations;
    if (handles.length !== 1) return null;
    const decl = await handles[0]!.resolve();
    return decl ?? null;
  };

  const isConstBindingDecl = (decl: TsNode): boolean =>
    ast.isVariableDeclaration(decl) &&
    Boolean(decl.parent) &&
    ast.isVariableDeclarationList(decl.parent) &&
    (decl.parent.flags & ast.NodeFlags.Const) !== 0;

  const isAsConstWrapped = (node: TsNode): TsExpression | null => {
    let cur = node;
    while (ast.isParenthesizedExpression(cur) || ast.isSatisfiesExpression(cur)) {
      cur = cur.expression;
    }
    if ((ast.isAsExpression(cur) || ast.isTypeAssertion(cur)) && isConstTypeNode(cur.type, ast)) {
      let inner = cur.expression;
      while (ast.isParenthesizedExpression(inner)) inner = inner.expression;
      return inner;
    }
    return null;
  };

  const isStrictlyStringType = async (type: TsType | undefined, depth = 0): Promise<boolean> => {
    if (!type || depth > 6 || asyncApi.isErrorType(type)) return false;
    if (
      (type.flags &
        (asyncApi.TypeFlags.Any |
          asyncApi.TypeFlags.Unknown |
          asyncApi.TypeFlags.Never |
          asyncApi.TypeFlags.Number |
          asyncApi.TypeFlags.NumberLiteral |
          asyncApi.TypeFlags.Boolean |
          asyncApi.TypeFlags.BooleanLiteral |
          asyncApi.TypeFlags.BigInt |
          asyncApi.TypeFlags.BigIntLiteral |
          asyncApi.TypeFlags.Undefined |
          asyncApi.TypeFlags.Null)) !==
      0
    ) {
      return false;
    }
    if (
      (type.flags &
        (asyncApi.TypeFlags.String |
          asyncApi.TypeFlags.StringLiteral |
          asyncApi.TypeFlags.TemplateLiteral)) !==
      0
    ) {
      return true;
    }
    if (asyncApi.isUnionType(type)) {
      const members = await type.getTypes();
      if (!members || members.length === 0) return false;
      for (const member of members) {
        if (!(await isStrictlyStringType(member, depth + 1))) return false;
      }
      return true;
    }
    return false;
  };

  const isImmutablePrimitiveType = async (
    type: TsType | undefined,
    depth = 0,
  ): Promise<boolean> => {
    if (!type || depth > 6 || asyncApi.isErrorType(type)) return false;
    if ((type.flags & (asyncApi.TypeFlags.Any | asyncApi.TypeFlags.Unknown)) !== 0) return false;
    const primitiveMask =
      asyncApi.TypeFlags.String |
      asyncApi.TypeFlags.StringLiteral |
      asyncApi.TypeFlags.TemplateLiteral |
      asyncApi.TypeFlags.Number |
      asyncApi.TypeFlags.NumberLiteral |
      asyncApi.TypeFlags.Boolean |
      asyncApi.TypeFlags.BooleanLiteral |
      asyncApi.TypeFlags.BigInt |
      asyncApi.TypeFlags.BigIntLiteral |
      asyncApi.TypeFlags.Undefined |
      asyncApi.TypeFlags.Null;
    if ((type.flags & primitiveMask) !== 0) return true;
    if (asyncApi.isUnionType(type)) {
      const members = await type.getTypes();
      if (!members || members.length === 0) return false;
      for (const member of members) {
        if (!(await isImmutablePrimitiveType(member, depth + 1))) return false;
      }
      return true;
    }
    return false;
  };

  const isMutationTarget = (node: TsNode): boolean => {
    const outer = unwrapOuterParensAndSatisfies(node, ast);
    const parent = outer.parent;
    if (!parent) return false;
    if (
      ast.isBinaryExpression(parent) &&
      parent.left === outer &&
      ast.isAssignmentOperator(parent.operatorToken.kind)
    ) {
      return true;
    }
    if (
      ast.isPrefixUnaryExpression(parent) &&
      (parent.operator === ast.SyntaxKind.PlusPlusToken ||
        parent.operator === ast.SyntaxKind.MinusMinusToken)
    ) {
      return true;
    }
    if (ast.isPostfixUnaryExpression(parent)) return true;
    if (ast.isDeleteExpression(parent)) return true;
    if (
      (ast.isForOfStatement(parent) || ast.isForInStatement(parent)) &&
      parent.initializer === outer
    ) {
      return true;
    }
    return false;
  };

  const sourceFileOfNode = (node: TsNode): TsSourceFile | null => {
    let cur: TsNode | undefined = node;
    while (cur) {
      if (ast.isSourceFile(cur)) return cur;
      cur = cur.parent;
    }
    return null;
  };

  const isExportedVariableDecl = (decl: TsNode): boolean => {
    const stmt = decl.parent?.parent;
    if (!stmt || !ast.isVariableStatement(stmt)) return false;
    return Boolean(stmt.modifiers?.some((m) => m.kind === ast.SyntaxKind.ExportKeyword));
  };

  /**
   * Proves that a module-private (non-exported) named `const` object/array container declared with
   * `as const` is never mutated and never escapes into an alias, export, dynamic import surface,
   * function call, return value, or non-primitive property leak.
   */
  const isSafeAsConstBinding = (
    checker: TsChecker,
    target: TsSymbol,
    decl: TsNode,
  ): Promise<boolean> => {
    const state = getCheckerState(checker);
    const existing = state.asConstBindingSafety.get(target);
    if (existing) return existing;

    const promise = (async (): Promise<boolean> => {
      if (isExportedVariableDecl(decl)) return false;

      const declSf = sourceFileOfNode(decl);
      if (!declSf) return false;
      const declDisplay = toDisplayPath(declSf.fileName);
      if (!declDisplay || !state.programUserFiles.has(declDisplay)) return false;

      const declLoaded = state.programUserFiles.get(declDisplay)!;
      const handles = await checker.getReferencesToSymbolInFile(declLoaded.fileName, target);
      for (const handle of handles) {
        const refNode = await handle.resolve();
        if (!refNode) return false;
        if (ast.isVariableDeclaration(decl) && refNode === decl.name) continue;

        if (refNode.parent && ast.isExportSpecifier(refNode.parent)) {
          const spec = refNode.parent;
          const exportDecl = spec.parent?.parent;
          const isTypeOnlyExport =
            spec.isTypeOnly ||
            (exportDecl !== undefined &&
              ast.isExportDeclaration(exportDecl) &&
              exportDecl.isTypeOnly);
          if (isTypeOnlyExport) continue;
          return false;
        }
        if (isInTypePosition(refNode, ast)) continue;

        const outer = unwrapOuterParensAndSatisfies(refNode, ast);
        const parent = outer.parent;
        if (!parent) return false;

        if (ast.isForOfStatement(parent) && parent.expression === outer) {
          continue;
        }

        if (ast.isPropertyAccessExpression(parent) && parent.expression === outer) {
          if (isMutationTarget(parent)) return false;
          if (parent.name.text === "length") continue;
          const propType = await checker.getTypeAtLocation(parent);
          if (!(await isImmutablePrimitiveType(propType))) return false;
          continue;
        }

        if (ast.isElementAccessExpression(parent) && parent.expression === outer) {
          if (isMutationTarget(parent)) return false;
          const elemType = await checker.getTypeAtLocation(parent);
          if (!(await isImmutablePrimitiveType(elemType))) return false;
          continue;
        }

        if (
          ast.isVariableDeclaration(parent) &&
          parent.initializer === outer &&
          isConstBindingDecl(parent) &&
          ast.isObjectBindingPattern(parent.name)
        ) {
          let allPrimitive = true;
          for (const el of parent.name.elements) {
            if (el.dotDotDotToken) {
              allPrimitive = false;
              break;
            }
            const bindType = await checker.getTypeAtLocation(el);
            if (!(await isImmutablePrimitiveType(bindType))) {
              allPrimitive = false;
              break;
            }
          }
          if (allPrimitive) continue;
          return false;
        }

        return false;
      }

      return true;
    })();
    state.asConstBindingSafety.set(target, promise);
    return promise;
  };

  const resolveAsConstContainer = async (
    checker: TsChecker,
    expr: TsExpression,
    visited: Set<TsSymbol>,
  ): Promise<TsExpression | null> => {
    const direct = isAsConstWrapped(expr);
    if (direct) return direct;

    let cur: TsNode = expr;
    while (ast.isParenthesizedExpression(cur) || ast.isSatisfiesExpression(cur)) {
      cur = cur.expression;
    }
    if (!ast.isIdentifier(cur)) return null;
    const sym = await checker.getSymbolAtLocation(cur);
    if (!sym) return null;
    const target = await followAlias(checker, sym);
    if (!target || visited.has(target)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(target);

    const decl = await resolveConstDeclaration(checker, target);
    if (
      !decl ||
      !isConstBindingDecl(decl) ||
      !ast.isVariableDeclaration(decl) ||
      !decl.initializer
    ) {
      return null;
    }
    if (!(await isSafeAsConstBinding(checker, target, decl))) {
      return null;
    }
    return resolveAsConstContainer(checker, decl.initializer, nextVisited);
  };

  const proveClosedArrayElements = async (
    checker: TsChecker,
    expr: TsExpression,
    visited: Set<TsSymbol>,
    insideAsConst = false,
  ): Promise<ProvenanceResult> => {
    let innerExpr: TsExpression = expr;
    while (ast.isParenthesizedExpression(innerExpr) || ast.isSatisfiesExpression(innerExpr)) {
      innerExpr = innerExpr.expression;
    }
    const container =
      insideAsConst && ast.isArrayLiteralExpression(innerExpr)
        ? innerExpr
        : await resolveAsConstContainer(checker, expr, visited);
    if (!container || !ast.isArrayLiteralExpression(container)) {
      return { closed: false, reason: "array expression is not an `as const` literal array" };
    }
    const out = new Set<string>();
    for (const elem of container.elements) {
      if (ast.isSpreadElement(elem)) {
        const spread = await proveClosedArrayElements(checker, elem.expression, visited, true);
        if (!spread.closed) return spread;
        for (const v of spread.values) {
          out.add(v);
          if (out.size > MAX_EXPANSION) {
            return { closed: false, reason: `closed expansion exceeds ${MAX_EXPANSION} entries` };
          }
        }
      } else if (ast.isOmittedExpression(elem)) {
        return { closed: false, reason: "sparse array hole is not closed" };
      } else {
        const item = await proveClosedValues(checker, elem, visited, false);
        if (!item.closed) return item;
        for (const v of item.values) {
          out.add(v);
          if (out.size > MAX_EXPANSION) {
            return { closed: false, reason: `closed expansion exceeds ${MAX_EXPANSION} entries` };
          }
        }
      }
    }
    if (out.size === 0) return { closed: false, reason: "empty closed array" };
    return { closed: true, values: [...out] };
  };

  const proveClosedObjectProp = async (
    checker: TsChecker,
    objLiteral: TsExpression,
    propNames: readonly string[],
    visited: Set<TsSymbol>,
  ): Promise<ProvenanceResult> => {
    if (!ast.isObjectLiteralExpression(objLiteral)) {
      return { closed: false, reason: "object expression is not an `as const` object literal" };
    }
    const propMap = new Map<string, TsExpression>();
    for (const prop of objLiteral.properties) {
      if (ast.isSpreadAssignment(prop)) {
        return { closed: false, reason: "object spread in lookup map is not proven closed" };
      }
      if (ast.isPropertyAssignment(prop)) {
        const key = ast.isIdentifier(prop.name)
          ? prop.name.text
          : ast.isStringLiteral(prop.name) || ast.isNoSubstitutionTemplateLiteral(prop.name)
            ? prop.name.text
            : ast.isNumericLiteral(prop.name)
              ? prop.name.text
              : null;
        if (key === null) {
          return { closed: false, reason: "computed property in object literal is not closed" };
        }
        propMap.set(key, prop.initializer);
      } else if (ast.isShorthandPropertyAssignment(prop) && ast.isIdentifier(prop.name)) {
        propMap.set(prop.name.text, prop.name);
      } else {
        return { closed: false, reason: "unsupported object literal member in lookup map" };
      }
    }
    const out = new Set<string>();
    for (const key of propNames) {
      const valExpr = propMap.get(key);
      if (!valExpr) {
        return { closed: false, reason: `property "${key}" not present on \`as const\` object` };
      }
      const proven = await proveClosedValues(checker, valExpr, visited, false);
      if (!proven.closed) return proven;
      for (const v of proven.values) {
        out.add(v);
        if (out.size > MAX_EXPANSION) {
          return { closed: false, reason: `closed expansion exceeds ${MAX_EXPANSION} entries` };
        }
      }
    }
    if (out.size === 0) return { closed: false, reason: "empty object lookup result" };
    return { closed: true, values: [...out] };
  };

  const proveClosedValues = async (
    checker: TsChecker,
    expr: TsExpression,
    visited: Set<TsSymbol>,
    allowPrimitiveCoercion: boolean,
  ): Promise<ProvenanceResult> => {
    if (ast.isParenthesizedExpression(expr) || ast.isSatisfiesExpression(expr)) {
      return proveClosedValues(checker, expr.expression, visited, allowPrimitiveCoercion);
    }

    if (ast.isAsExpression(expr) || ast.isTypeAssertion(expr)) {
      if (isConstTypeNode(expr.type, ast)) {
        return proveClosedValues(checker, expr.expression, visited, allowPrimitiveCoercion);
      }
      return { closed: false, reason: "type assertion breaks closed value provenance" };
    }

    if (ast.isNonNullExpression(expr)) {
      return { closed: false, reason: "non-null assertion breaks closed value provenance" };
    }

    if (ast.isStringLiteral(expr) || ast.isNoSubstitutionTemplateLiteral(expr)) {
      return { closed: true, values: [expr.text] };
    }

    if (allowPrimitiveCoercion) {
      if (ast.isNumericLiteral(expr)) return { closed: true, values: [expr.text] };
      if (ast.isTrueLiteral(expr)) return { closed: true, values: ["true"] };
      if (ast.isFalseLiteral(expr)) return { closed: true, values: ["false"] };
    }

    if (ast.isTemplateExpression(expr)) {
      let acc: string[] = [expr.head.text];
      for (const span of expr.templateSpans) {
        const spanRes = await proveClosedValues(checker, span.expression, visited, true);
        if (!spanRes.closed) return spanRes;
        const tail = span.literal.text;
        const next: string[] = [];
        for (const prefix of acc) {
          for (const val of spanRes.values) {
            next.push(`${prefix}${val}${tail}`);
            if (next.length > MAX_EXPANSION) {
              return {
                closed: false,
                reason: `template expansion exceeds ${MAX_EXPANSION} entries`,
              };
            }
          }
        }
        acc = next;
      }
      return { closed: true, values: [...new Set(acc)] };
    }

    if (ast.isConditionalExpression(expr)) {
      const [t, f] = await Promise.all([
        proveClosedValues(checker, expr.whenTrue, visited, allowPrimitiveCoercion),
        proveClosedValues(checker, expr.whenFalse, visited, allowPrimitiveCoercion),
      ]);
      if (!t.closed) return t;
      if (!f.closed) return f;
      const merged = [...new Set([...t.values, ...f.values])];
      if (merged.length > MAX_EXPANSION) {
        return { closed: false, reason: `conditional expansion exceeds ${MAX_EXPANSION} entries` };
      }
      return { closed: true, values: merged };
    }

    if (ast.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind;
      if (op === ast.SyntaxKind.PlusToken) {
        const [leftType, rightType] = await Promise.all([
          checker.getTypeAtLocation(expr.left),
          checker.getTypeAtLocation(expr.right),
        ]);
        if (!(await isStrictlyStringType(leftType)) || !(await isStrictlyStringType(rightType))) {
          return {
            closed: false,
            reason: "binary '+' requires both operands to have strictly string types",
          };
        }
        const [l, r] = await Promise.all([
          proveClosedValues(checker, expr.left, visited, false),
          proveClosedValues(checker, expr.right, visited, false),
        ]);
        if (!l.closed) return l;
        if (!r.closed) return r;
        const out = new Set<string>();
        for (const lv of l.values) {
          for (const rv of r.values) {
            out.add(`${lv}${rv}`);
            if (out.size > MAX_EXPANSION) {
              return { closed: false, reason: `concatenation exceeds ${MAX_EXPANSION} entries` };
            }
          }
        }
        return { closed: true, values: [...out] };
      }
      if (op === ast.SyntaxKind.BarBarToken || op === ast.SyntaxKind.QuestionQuestionToken) {
        const [l, r] = await Promise.all([
          proveClosedValues(checker, expr.left, visited, allowPrimitiveCoercion),
          proveClosedValues(checker, expr.right, visited, allowPrimitiveCoercion),
        ]);
        if (!l.closed) return l;
        if (!r.closed) return r;
        const merged = [...new Set([...l.values, ...r.values])];
        if (merged.length > MAX_EXPANSION) {
          return {
            closed: false,
            reason: `logical branch expansion exceeds ${MAX_EXPANSION} entries`,
          };
        }
        return { closed: true, values: merged };
      }
      return { closed: false, reason: "unsupported binary expression" };
    }

    if (ast.isIdentifier(expr)) {
      const locType = await checker.getTypeAtLocation(expr);
      if (
        !locType ||
        asyncApi.isErrorType(locType) ||
        (locType.flags & (asyncApi.TypeFlags.Any | asyncApi.TypeFlags.Unknown)) !== 0
      ) {
        return { closed: false, reason: `identifier "${expr.text}" has any/unknown/error type` };
      }
      const sym = await checker.getSymbolAtLocation(expr);
      if (!sym) return { closed: false, reason: `unresolved identifier "${expr.text}"` };
      const target = await followAlias(checker, sym);
      if (!target) return { closed: false, reason: `unresolved alias "${expr.text}"` };
      if (visited.has(target)) {
        return { closed: false, reason: `cyclic binding "${expr.text}"` };
      }
      const nextVisited = new Set(visited);
      nextVisited.add(target);

      const decl = await resolveConstDeclaration(checker, target);
      if (!decl) {
        return {
          closed: false,
          reason: `binding "${expr.text}" has multiple or missing declarations`,
        };
      }

      if (ast.isEnumMember(decl)) {
        if (decl.initializer) {
          return proveClosedValues(checker, decl.initializer, nextVisited, allowPrimitiveCoercion);
        }
        return { closed: false, reason: `enum member "${expr.text}" has no literal initializer` };
      }

      if (ast.isBindingElement(decl)) {
        const pattern = decl.parent;
        if (
          pattern &&
          ast.isObjectBindingPattern(pattern) &&
          pattern.parent &&
          isConstBindingDecl(pattern.parent) &&
          ast.isVariableDeclaration(pattern.parent) &&
          pattern.parent.initializer &&
          !decl.dotDotDotToken
        ) {
          const propName = decl.propertyName
            ? ast.isIdentifier(decl.propertyName)
              ? decl.propertyName.text
              : ast.isStringLiteral(decl.propertyName)
                ? decl.propertyName.text
                : null
            : decl.name && ast.isIdentifier(decl.name)
              ? decl.name.text
              : null;
          if (propName !== null) {
            const container = await resolveAsConstContainer(
              checker,
              pattern.parent.initializer,
              nextVisited,
            );
            if (container && ast.isObjectLiteralExpression(container)) {
              return proveClosedObjectProp(checker, container, [propName], nextVisited);
            }
          }
        }
        return {
          closed: false,
          reason: `destructured binding "${expr.text}" is not from an \`as const\` literal`,
        };
      }

      if (!isConstBindingDecl(decl) || !ast.isVariableDeclaration(decl)) {
        return {
          closed: false,
          reason: `binding "${expr.text}" is mutable or a function parameter`,
        };
      }

      if (!decl.initializer && decl.parent?.parent && ast.isForOfStatement(decl.parent.parent)) {
        return proveClosedArrayElements(checker, decl.parent.parent.expression, nextVisited);
      }

      if (!decl.initializer) {
        return { closed: false, reason: `const binding "${expr.text}" has no initializer` };
      }

      return proveClosedValues(checker, decl.initializer, nextVisited, allowPrimitiveCoercion);
    }

    if (ast.isPropertyAccessExpression(expr)) {
      const container = await resolveAsConstContainer(checker, expr.expression, visited);
      if (container && ast.isObjectLiteralExpression(container)) {
        return proveClosedObjectProp(checker, container, [expr.name.text], visited);
      }
      const sym = await checker.getSymbolAtLocation(expr);
      if (sym) {
        const decl = await resolveConstDeclaration(checker, sym);
        if (decl && ast.isEnumMember(decl) && decl.initializer) {
          return proveClosedValues(checker, decl.initializer, visited, allowPrimitiveCoercion);
        }
      }
      return { closed: false, reason: "property access is not on an `as const` literal object" };
    }

    if (ast.isElementAccessExpression(expr)) {
      const container = await resolveAsConstContainer(checker, expr.expression, visited);
      if (!container) {
        return { closed: false, reason: "element access target is not an `as const` literal" };
      }
      if (ast.isArrayLiteralExpression(container)) {
        const hasSpread = container.elements.some((el) => ast.isSpreadElement(el));
        let idxNode: TsNode = expr.argumentExpression;
        while (ast.isParenthesizedExpression(idxNode)) idxNode = idxNode.expression;
        if (!hasSpread && ast.isNumericLiteral(idxNode)) {
          const i = Number(idxNode.text);
          const elem = Number.isInteger(i) ? container.elements[i] : undefined;
          if (!elem || ast.isOmittedExpression(elem)) {
            return { closed: false, reason: `index ${idxNode.text} is out of bounds` };
          }
          return proveClosedValues(checker, elem, visited, allowPrimitiveCoercion);
        }
        const idxType = await checker.getTypeAtLocation(expr.argumentExpression);
        if (
          idxType &&
          !asyncApi.isErrorType(idxType) &&
          (idxType.flags & (asyncApi.TypeFlags.Number | asyncApi.TypeFlags.NumberLiteral)) !== 0 &&
          (idxType.flags & (asyncApi.TypeFlags.Any | asyncApi.TypeFlags.Unknown)) === 0
        ) {
          return proveClosedArrayElements(checker, expr.expression, visited);
        }
        return { closed: false, reason: "array index is not a proven numeric index" };
      }
      if (ast.isObjectLiteralExpression(container)) {
        const keyRes = await proveClosedValues(checker, expr.argumentExpression, visited, true);
        if (!keyRes.closed) return keyRes;
        return proveClosedObjectProp(checker, container, keyRes.values, visited);
      }
      return { closed: false, reason: "element access is not on a closed literal container" };
    }

    if (ast.isCallExpression(expr)) {
      return { closed: false, reason: "function call return value is not positively closed" };
    }

    return {
      closed: false,
      reason: "expression cannot be positively proven to a closed literal set",
    };
  };

  const extractDisplayCandidates = async (
    checker: TsChecker,
    arg: TsExpression,
    knownKeys: ReadonlySet<string>,
  ): Promise<{ readonly values: readonly string[]; readonly isTemplate: boolean }> => {
    const inner = stripDisplayAssertions(arg, ast);
    const isTemplate = ast.isTemplateExpression(inner);

    if (isTemplate) {
      let acc: string[] = [inner.head.text];
      let allFinite = true;
      for (const span of inner.templateSpans) {
        const spanType = await checker.getTypeAtLocation(span.expression);
        const spanVals = await collectFiniteStringsFromType(spanType, tsApi);
        if (!spanVals) {
          allFinite = false;
          break;
        }
        const tail = span.literal.text;
        const next: string[] = [];
        for (const prefix of acc) {
          for (const v of spanVals) {
            next.push(`${prefix}${v}${tail}`);
            if (next.length > MAX_EXPANSION) {
              allFinite = false;
              break;
            }
          }
          if (!allFinite) break;
        }
        if (!allFinite) break;
        acc = next;
      }
      if (allFinite) {
        return { values: [...new Set(acc)], isTemplate: true };
      }

      const prefix = inner.head.text;
      const lastSpan = inner.templateSpans[inner.templateSpans.length - 1];
      const suffix = lastSpan ? lastSpan.literal.text : "";
      if (prefix.length > 0 || suffix.length > 0) {
        const matched: string[] = [];
        for (const candidate of knownKeys) {
          if (
            candidate.startsWith(prefix) &&
            candidate.endsWith(suffix) &&
            candidate.length >= prefix.length + suffix.length
          ) {
            matched.push(candidate);
          }
        }
        return { values: matched, isTemplate: false };
      }
      return { values: [], isTemplate: true };
    }

    const innerType = await checker.getTypeAtLocation(inner);
    const finite = await collectFiniteStringsFromType(innerType, tsApi);
    if (finite) return { values: finite, isTemplate: false };
    return { values: [], isTemplate: false };
  };

  return {
    resolveConstDeclaration,
    isConstBindingDecl,
    isExportedVariableDecl,
    sourceFileOfNode,
    isMutationTarget,
    proveClosedValues,
    extractDisplayCandidates,
  };
}
