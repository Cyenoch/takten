import type {
  TsApiModules,
  TsAsExpression,
  TsCallExpression,
  TsChecker,
  TsElementAccessExpression,
  TsExpression,
  TsNode,
  TsObjectBindingPattern,
  TsPropertyAccessExpression,
  TsSymbol,
  TsType,
  TsTypeAssertion,
  TsTypeNode,
} from "../tsApi";
import type { CodeLocation, CodeRefConfidence, CodeRefTarget, UnknownCodeReason } from "../types";
import {
  CONTEXTUAL_CONCURRENCY,
  I18N_SENSITIVE_PROPS,
  LOADED_TABLE_SENSITIVE_PROPS,
  TABLES_COLLECTION_METHODS,
  TABLES_KEYED_METHODS,
  TABLES_METHODS,
  TABLES_SAFE_METHODS,
  enclosingChoice,
  ensureTableMeta,
  isConstTypeNode,
  isDeclarationName,
  isInTypePosition,
  makeLocator,
  staticMemberName,
  stripDisplayAssertions,
  unwrapOuterParensAndSatisfies,
  valueBranches,
  type CheckerState,
  type LoadedFile,
  type SnapshotMetadata,
} from "./constants";
import { createEscapeGuardChecker } from "./escapeGuards";
import type { ProvenanceProver } from "./provenance";
import type { TypeClassifiers } from "./typeClassifiers";

export type TargetSpec =
  | { readonly kind: "message" }
  | { readonly kind: "table-row"; readonly table: string }
  | { readonly kind: "table-column"; readonly table: string };

export interface FileScanEnv {
  readonly tsApi: TsApiModules;
  readonly index: SnapshotMetadata;
  readonly toDisplayPath: (fsPath: string) => string | null;
  readonly getCheckerState: (checker: TsChecker) => CheckerState;
  readonly classifiers: TypeClassifiers;
  readonly provenance: ProvenanceProver;
  readonly checkAborted: () => void;
  readonly pushUnknownReason: (entry: UnknownCodeReason) => void;
  readonly recordSite: (
    target: CodeRefTarget,
    confidence: CodeRefConfidence,
    file: string,
    startOffset: number,
    endOffset: number,
    location: CodeLocation,
  ) => void;
  readonly recordMissingMessageKey: (key: string, file: string, loc: CodeLocation) => void;
  readonly forEachConcurrent?: <T>(
    items: readonly T[],
    concurrency: number,
    fn: (item: T) => Promise<void>,
  ) => Promise<void>;
}

async function defaultBatchedForEach<T>(
  items: readonly T[],
  concurrency: number,
  checkAborted: () => void,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += concurrency) {
    checkAborted();
    await Promise.all(items.slice(i, i + concurrency).map(fn));
  }
}

export async function scanSingleFile(loaded: LoadedFile, env: FileScanEnv): Promise<void> {
  const {
    tsApi,
    index,
    toDisplayPath,
    getCheckerState,
    classifiers,
    provenance,
    checkAborted,
    pushUnknownReason,
    recordSite,
    recordMissingMessageKey,
  } = env;
  const { ast, async: asyncApi } = tsApi;
  const {
    isObviouslyPrimitiveType,
    followAlias,
    valueSymbols,
    moduleValues,
    isTableRefType,
    isExportedVariableDecl,
    unwrapNullableType,
    isI18nType,
    isTextApiType,
    isTablesServiceType,
    projectedTables,
    tableOrigins,
    resolveLoadedTables,
    resolveTableSources,
    resolveRowTables,
    isSetMessageSymbol,
    resolveServiceHolderInfo,
  } = classifiers;
  const { isConstBindingDecl, proveClosedValues, extractDisplayCandidates } = provenance;

  checkAborted();
  const { sf, display, project } = loaded;
  const checker = project.checker;
  const state = getCheckerState(checker);
  const locate = makeLocator(sf.text, ast);

  const locOf = (
    node: TsNode,
  ): { readonly start: number; readonly end: number; readonly loc: CodeLocation } => {
    const start = ast.skipTrivia(sf.text, node.pos);
    const end = node.end;
    return { start, end, loc: locate(start) };
  };

  const addUnknown = (
    scope: UnknownCodeReason["scope"],
    kind: UnknownCodeReason["kind"],
    message: string,
    node: TsNode,
    table?: string,
  ): void => {
    const { loc } = locOf(node);
    pushUnknownReason({
      scope,
      ...(table !== undefined ? { table } : {}),
      kind,
      message,
      file: display,
      location: { ...loc, file: display },
    });
  };

  const consumedTableRefArgs = new Set<TsNode>();
  const isConsumedTableRef = async (node: TsNode) => {
    const value = enclosingChoice(node, ast);
    if (consumedTableRefArgs.has(value)) return true;
    if (!(await classifiers.isTableArgument(loaded, value))) return false;
    consumedTableRefArgs.add(value);
    return true;
  };

  const reportTableValue = async (target: TsSymbol, node: TsNode) => {
    const ids = state.tableIdsSymbols.get(target);
    if (ids) {
      for (const table of ids) {
        addUnknown(
          "table-rows",
          "collection-access",
          `Table ID list for "${table}" is read directly`,
          node,
          table,
        );
      }
    } else if (state.tableRefSymbols.has(target)) {
      if (await isConsumedTableRef(node)) return;
      const table = state.tableRefSymbols.get(target)?.name;
      addUnknown(
        "table-rows",
        "table-escape",
        `Table descriptor${table ? ` "${table}"` : ""} escapes direct Tables API call`,
        node,
        table,
      );
    }
  };

  const reportModuleUse = async (target: TsSymbol, node: TsNode) => {
    for (const value of await moduleValues(checker, target, node))
      await reportTableValue(value, node);
  };

  // Only suppress contextual guesses for ambiguous reads. A known descriptor can
  // intentionally depend on another table's ID type as well as its own keys.
  const ambiguousKeys = new Set<TsNode>();
  const analyzeKeyArg = async (arg: TsExpression, spec: TargetSpec): Promise<void> => {
    const { start, end, loc } = locOf(arg);
    const knownKeys: ReadonlySet<string> =
      spec.kind === "message"
        ? index.knownMessageKeys
        : spec.kind === "table-row"
          ? ensureTableMeta(index.knownTables, spec.table).rowIds
          : ensureTableMeta(index.knownTables, spec.table).columns;

    const emit = (value: string, confidence: CodeRefConfidence): void => {
      if (spec.kind === "message") {
        recordSite({ kind: "message", key: value }, confidence, display, start, end, loc);
      } else if (spec.kind === "table-row") {
        recordSite(
          { kind: "table-row", table: spec.table, key: value },
          confidence,
          display,
          start,
          end,
          loc,
        );
      } else {
        recordSite(
          { kind: "table-column", table: spec.table, column: value },
          confidence,
          display,
          start,
          end,
          loc,
        );
      }
    };

    const proven = await proveClosedValues(checker, arg, new Set(), false);
    if (proven.closed) {
      const confidence: CodeRefConfidence = proven.values.length === 1 ? "confirmed" : "possible";
      const isTemplate = ast.isTemplateExpression(stripDisplayAssertions(arg, ast));
      for (const value of proven.values) {
        if (spec.kind === "message" && isTemplate && knownKeys.size > 0 && !knownKeys.has(value)) {
          recordMissingMessageKey(value, display, loc);
        } else {
          emit(value, confidence);
        }
      }
      return;
    }

    if (spec.kind === "message") {
      addUnknown("messages", "unclosed-expression", proven.reason, arg);
    } else if (spec.kind === "table-row") {
      addUnknown("table-rows", "unclosed-expression", proven.reason, arg, spec.table);
    } else {
      addUnknown("table-columns", "unclosed-expression", proven.reason, arg, spec.table);
    }

    const displayCands = await extractDisplayCandidates(checker, arg, knownKeys);
    for (const value of displayCands.values) {
      if (
        spec.kind === "message" &&
        displayCands.isTemplate &&
        knownKeys.size > 0 &&
        !knownKeys.has(value)
      ) {
        recordMissingMessageKey(value, display, loc);
      } else if (knownKeys.size === 0 || knownKeys.has(value)) {
        emit(value, "possible");
      }
    }
  };

  // Single-pass AST node collection
  const calls: TsCallExpression[] = [];
  const members: (TsPropertyAccessExpression | TsElementAccessExpression)[] = [];
  const bindingPatterns: TsObjectBindingPattern[] = [];
  const identifiers: TsNode[] = [];
  const assertions: (TsAsExpression | TsTypeAssertion)[] = [];
  const knownAllStrings = new Set<string>(index.knownMessageKeys);
  for (const meta of index.knownTables.values()) {
    for (const id of meta.rowIds) knownAllStrings.add(id);
  }

  const candidateLiterals: { lit: import("typescript/ast").StringLiteralLikeNode; key: TsNode }[] =
    [];
  const keyCalls = new Set<TsCallExpression>();
  const declaredKeys = new Map<import("typescript/ast").ArrayLiteralExpression, string>();
  const newExprs: import("typescript/ast").NewExpression[] = [];
  const instanceExprCandidates: TsExpression[] = [];

  const collect = (node: TsNode): void => {
    if (ast.isCallExpression(node)) {
      calls.push(node);
      instanceExprCandidates.push(node);
    } else if (ast.isNewExpression(node)) {
      newExprs.push(node);
      instanceExprCandidates.push(node);
    } else if (
      ast.isYieldExpression(node) ||
      ast.isAwaitExpression(node) ||
      node.kind === ast.SyntaxKind.ThisKeyword
    ) {
      instanceExprCandidates.push(node as TsExpression);
    } else if (ast.isPropertyAccessExpression(node) || ast.isElementAccessExpression(node)) {
      // Visit a receiver before its column, including mixed dot/index chains.
      node.forEachChild(collect);
      members.push(node);
      return;
    } else if (ast.isObjectBindingPattern(node)) {
      bindingPatterns.push(node);
    } else if (ast.isIdentifier(node)) {
      identifiers.push(node);
    } else if (ast.isAsExpression(node) || ast.isTypeAssertion(node)) {
      if (!isConstTypeNode(node.type, ast)) assertions.push(node);
    } else if (ast.isArrayLiteralExpression(node)) {
      const table = state.declaredKeyLists.get(node);
      if (table) declaredKeys.set(node, table);
    } else if (ast.isStringLiteralLikeNode(node) && knownAllStrings.has(node.text)) {
      if (isInTypePosition(node, ast) || isDeclarationName(node, ast)) return;
      const parent = node.parent;
      if (
        (ast.isAsExpression(parent) || ast.isTypeAssertion(parent)) &&
        !isConstTypeNode(parent.type, ast)
      )
        return;
      let key: TsNode = node;
      while (
        ast.isParenthesizedExpression(key.parent) ||
        valueBranches(key.parent, ast)?.includes(key)
      ) {
        key = key.parent;
      }
      candidateLiterals.push({ lit: node, key });
      if (ast.isCallExpression(key.parent)) keyCalls.add(key.parent);
    }
    node.forEachChild(collect);
  };
  sf.forEachChild(collect);
  for (const [list, table] of declaredKeys) {
    for (const key of list.elements) {
      checkAborted();
      await analyzeKeyArg(key, { kind: "table-row", table });
    }
  }

  const consumedCalleeNodes = new Set<TsNode>();
  const consumedByIdExprs = new Set<TsNode>();
  for (const newExpr of newExprs) {
    let callee: TsNode = newExpr.expression;
    while (ast.isParenthesizedExpression(callee)) callee = callee.expression;
    consumedCalleeNodes.add(callee);
  }

  // Batch-prefetch expression types in a single IPC call per file.
  const batchTypeNodeSet = new Set<TsNode>();
  for (const call of calls) {
    let callee: TsNode = call.expression;
    while (ast.isParenthesizedExpression(callee)) callee = callee.expression;
    if (ast.isPropertyAccessExpression(callee) || ast.isElementAccessExpression(callee)) {
      batchTypeNodeSet.add(callee.expression);
    }
    batchTypeNodeSet.add(call);
  }
  for (const member of members) batchTypeNodeSet.add(member.expression);
  for (const pattern of bindingPatterns) {
    batchTypeNodeSet.add(pattern);
    if (ast.isVariableDeclaration(pattern.parent) && pattern.parent.initializer) {
      batchTypeNodeSet.add(pattern.parent.initializer);
    }
  }
  for (const instExpr of instanceExprCandidates) batchTypeNodeSet.add(instExpr);

  const batchTypeNodes = [...batchTypeNodeSet];
  const batchTypes =
    batchTypeNodes.length > 0 ? await checker.getTypeAtLocation(batchTypeNodes) : [];
  const nodeTypeMap = new Map<TsNode, TsType>();
  for (let i = 0; i < batchTypeNodes.length; i++) {
    const t = batchTypes[i];
    if (t) nodeTypeMap.set(batchTypeNodes[i]!, t);
  }
  const getTypeOfNode = async (node: TsNode): Promise<TsType> => {
    const cached = nodeTypeMap.get(node);
    if (cached) return cached;
    const t = await checker.getTypeAtLocation(node);
    nodeTypeMap.set(node, t);
    return t;
  };

  const rowReads = new Map<TsNode, string | null>();
  const markUnknownCollection = (node: TsNode) => {
    const outer = unwrapOuterParensAndSatisfies(node, ast);
    const member = outer.parent;
    if (
      (ast.isPropertyAccessExpression(member) || ast.isElementAccessExpression(member)) &&
      member.expression === outer
    ) {
      rowReads.set(member, null);
      if (ast.isElementAccessExpression(member)) ambiguousKeys.add(member.argumentExpression);
    }
  };

  const handleByIdResult = async (byIdExpr: TsNode, table: string): Promise<void> => {
    const outer = unwrapOuterParensAndSatisfies(byIdExpr, ast);
    const parent = outer.parent;
    if (parent && ast.isPropertyAccessExpression(parent) && parent.expression === outer) {
      consumedByIdExprs.add(parent);
      rowReads.set(parent, table);
      const { start, end, loc } = locOf(parent.name);
      recordSite(
        { kind: "table-row", table, key: parent.name.text },
        "confirmed",
        display,
        start,
        end,
        loc,
      );
      return;
    }
    if (parent && ast.isElementAccessExpression(parent) && parent.expression === outer) {
      consumedByIdExprs.add(parent);
      rowReads.set(parent, table);
      await analyzeKeyArg(parent.argumentExpression, { kind: "table-row", table });
      return;
    }
    addUnknown(
      "table-rows",
      "table-escape",
      `byId map for table "${table}" escapes direct property/index read`,
      byIdExpr,
      table,
    );
  };

  // A read's actual source takes precedence over a structurally compatible row type.
  const rowTableAt = async (node: TsNode, type: TsType | undefined) => {
    if (rowReads.has(node)) return rowReads.get(node);
    const owners = await resolveRowTables(checker, type);
    if (!owners) return undefined;
    const tables = new Set<string>();
    for (const origin of await tableOrigins(checker, node)) {
      if (!("kind" in origin)) continue;
      if (rowReads.has(origin)) {
        const table = rowReads.get(origin);
        if (!table) return null;
        tables.add(table);
      } else {
        if (ast.isPropertyAccessExpression(origin) || ast.isElementAccessExpression(origin)) {
          const source = await projectedTables(checker, origin.expression);
          if (source) {
            if (!source.complete) return null;
            for (const name of source.tables) tables.add(name);
            continue;
          }
        }
        const inferred =
          origin === node ? owners : await resolveRowTables(checker, await getTypeOfNode(origin));
        for (const table of inferred ?? owners) tables.add(table);
      }
    }
    if (tables.size === 1) return tables.values().next().value;
    for (const table of tables) {
      addUnknown(
        "table-columns",
        "dynamic-property",
        "Row type belongs to multiple tables",
        node,
        table,
      );
    }
    return null;
  };

  const loadedTableAt = async (node: TsNode, type: TsType | undefined) => {
    const owners = await resolveLoadedTables(checker, type, node);
    if (!owners?.tables.length) return undefined;
    if (owners.complete && owners.tables.length === 1) return owners.tables[0];
    for (const table of owners.tables) {
      addUnknown(
        "table-rows",
        "table-escape",
        `Loaded table selection may read "${table}"`,
        node,
        table,
      );
    }
    return null;
  };

  // Stage 1: Analyze CallExpressions
  const unconsumedDirectCallees: TsNode[] = [];
  for (const call of calls) {
    checkAborted();
    let callee: TsNode = call.expression;
    while (ast.isParenthesizedExpression(callee)) callee = callee.expression;

    if (ast.isPropertyAccessExpression(callee) || ast.isElementAccessExpression(callee)) {
      const methodName = staticMemberName(callee, ast);
      if (methodName !== null) {
        const recvType = await getTypeOfNode(callee.expression);

        if (
          (methodName === "t" || methodName === "message") &&
          (await isI18nType(checker, recvType))
        ) {
          consumedCalleeNodes.add(callee);
          const arg0 = call.arguments[0];
          if (arg0) await analyzeKeyArg(arg0, { kind: "message" });
          continue;
        }

        if (methodName === "message" && (await isTextApiType(checker, recvType))) {
          consumedCalleeNodes.add(callee);
          const arg0 = call.arguments[0];
          if (arg0) await analyzeKeyArg(arg0, { kind: "message" });
          continue;
        }

        if (TABLES_METHODS.has(methodName) && (await isTablesServiceType(checker, recvType))) {
          consumedCalleeNodes.add(callee);
          if (methodName === "invalidateSubpackage") {
            continue;
          }
          const refArg = call.arguments[0];
          if (refArg) {
            consumedTableRefArgs.add(refArg);
            const sources = await resolveTableSources(checker, refArg);
            const tables = [...new Set(sources?.map((source) => source.name))];
            const table = tables.length === 1 ? tables[0] : undefined;
            if (TABLES_KEYED_METHODS.has(methodName)) {
              if (methodName !== "has") rowReads.set(call, table ?? null);
              if (sources && !table && call.arguments[1]) ambiguousKeys.add(call.arguments[1]);
            } else if (!table) {
              markUnknownCollection(call);
            }
            if (!sources) {
              addUnknown(
                "table-rows",
                "table-escape",
                `tables.${methodName}() called with dynamic or unresolved table descriptor`,
                refArg,
              );
              continue;
            }
            // Main status checks validate the full key set. Subpackage status only
            // checks the binding, and generated descriptors follow CSV changes.
            for (const source of sources) {
              if (
                !source.dynamicKeys ||
                (methodName === "isLoaded" && source.dynamicKeys === "subpackage")
              )
                continue;
              addUnknown(
                "table-rows",
                "collection-access",
                `Table "${source.name}" requires an unresolved key list`,
                refArg,
                source.name,
              );
            }
            if (methodName === "isLoaded") continue;
            if (!table) {
              for (const candidate of tables) {
                addUnknown(
                  "table-rows",
                  "table-escape",
                  `tables.${methodName}() may use "${candidate}"`,
                  refArg,
                  candidate,
                );
              }
              continue;
            }
            if (TABLES_KEYED_METHODS.has(methodName)) {
              if (call.arguments.length > 2) {
                addUnknown(
                  "table-rows",
                  "collection-access",
                  `tables.${methodName}(${table}, ...) queries a composite table key`,
                  call,
                  table,
                );
              } else {
                const keyArg = call.arguments[1];
                if (keyArg) await analyzeKeyArg(keyArg, { kind: "table-row", table });
              }
            } else if (methodName === "load") {
              // Only a yielded effect exposes the loaded instance to the escape checks below.
              const parent = enclosingChoice(call, ast).parent;
              if (
                !ast.isYieldExpression(parent) &&
                !ast.isExpressionStatement(parent) &&
                !ast.isVoidExpression(parent)
              ) {
                addUnknown(
                  "table-rows",
                  "table-escape",
                  `Load of "${table}" escapes direct consumption`,
                  call,
                  table,
                );
              }
            } else if (methodName === "byId") {
              await handleByIdResult(call, table);
            } else if (methodName === "constants" || methodName === "values") {
              const outer = unwrapOuterParensAndSatisfies(call, ast);
              const parent = outer.parent;
              if (
                parent &&
                (ast.isPropertyAccessExpression(parent) || ast.isElementAccessExpression(parent)) &&
                parent.expression === outer
              ) {
                await handleByIdResult(call, table);
              } else {
                addUnknown(
                  "table-rows",
                  "collection-access",
                  `tables.${methodName}(${table}) reads the entire row collection`,
                  call,
                  table,
                );
              }
            } else if (TABLES_COLLECTION_METHODS.has(methodName)) {
              addUnknown(
                "table-rows",
                "collection-access",
                `tables.${methodName}(${table}) reads the entire row collection`,
                call,
                table,
              );
            }
          }
          continue;
        }

        if (TABLES_KEYED_METHODS.has(methodName) || TABLES_COLLECTION_METHODS.has(methodName)) {
          const loadedTable = await loadedTableAt(callee.expression, recvType);
          if (loadedTable === null) {
            consumedCalleeNodes.add(callee);
            rowReads.set(call, null);
            if (call.arguments[0]) ambiguousKeys.add(call.arguments[0]);
            continue;
          }
          if (loadedTable) {
            consumedCalleeNodes.add(callee);
            if (TABLES_KEYED_METHODS.has(methodName)) {
              if (methodName !== "has") rowReads.set(call, loadedTable);
              if (call.arguments.length > 1) {
                addUnknown(
                  "table-rows",
                  "collection-access",
                  `loaded.${methodName}(...) queries a composite "${loadedTable}" key`,
                  call,
                  loadedTable,
                );
              } else {
                const arg0 = call.arguments[0];
                if (arg0) await analyzeKeyArg(arg0, { kind: "table-row", table: loadedTable });
              }
            } else {
              addUnknown(
                "table-rows",
                "collection-access",
                `loaded.${methodName} reads the entire "${loadedTable}" row collection`,
                call,
                loadedTable,
              );
            }
            continue;
          }
        }
      }
    }

    // A detached or projected method can retain one branch's signature. Its escape is
    // checked separately, and neither its result nor its argument identifies a unique table.
    if (
      call.arguments.length &&
      (keyCalls.has(call) || (await resolveRowTables(checker, await getTypeOfNode(call))))
    ) {
      const sources = await projectedTables(checker, call.expression);
      if (sources && (!sources.complete || sources.tables.length > 1)) {
        rowReads.set(call, null);
        for (const argument of call.arguments) ambiguousKeys.add(argument);
        continue;
      }
    }

    if (ast.isIdentifier(callee) || ast.isPropertyAccessExpression(callee)) {
      unconsumedDirectCallees.push(callee);
    }
  }

  if (unconsumedDirectCallees.length > 0) {
    const calleeSyms = await checker.getSymbolAtLocation(unconsumedDirectCallees);
    for (let i = 0; i < unconsumedDirectCallees.length; i++) {
      checkAborted();
      const callee = unconsumedDirectCallees[i]!;
      const sym = calleeSyms[i];
      if (sym && (await isSetMessageSymbol(checker, sym))) {
        consumedCalleeNodes.add(callee);
        let callNode: TsNode | undefined = callee.parent;
        while (callNode && ast.isParenthesizedExpression(callNode)) callNode = callNode.parent;
        if (callNode && ast.isCallExpression(callNode)) {
          const keyArg = callNode.arguments[2];
          if (keyArg) await analyzeKeyArg(keyArg, { kind: "message" });
        }
      }
    }
  }

  // Stage 2: Resolve reads and escapes in receiver order.
  const valueAccesses: TsNode[] = calls.filter(
    (call) => call.expression.kind === ast.SyntaxKind.ImportKeyword,
  );
  for (const member of members) {
    checkAborted();
    if (consumedCalleeNodes.has(member) || consumedByIdExprs.has(member)) continue;
    const indexed = ast.isElementAccessExpression(member);
    const name = staticMemberName(member, ast);
    const recvType = await getTypeOfNode(member.expression);
    if (
      (indexed || (name && I18N_SENSITIVE_PROPS.has(name))) &&
      (await isI18nType(checker, recvType))
    ) {
      addUnknown(
        "messages",
        "method-escape",
        indexed
          ? "Computed or unbound element access on i18n instance"
          : `i18n.${name} is unbound or escapes direct invocation`,
        member,
      );
      continue;
    }
    if ((indexed || name === "message") && (await isTextApiType(checker, recvType))) {
      addUnknown(
        "messages",
        "method-escape",
        indexed
          ? "Computed or unbound element access on TextApi instance"
          : "TextApi.message is unbound or escapes direct invocation",
        member,
      );
      continue;
    }
    if (
      (indexed || (name && TABLES_METHODS.has(name) && !TABLES_SAFE_METHODS.has(name))) &&
      (await isTablesServiceType(checker, recvType))
    ) {
      addUnknown(
        "table-rows",
        "method-escape",
        indexed
          ? "Computed or unbound element access on Tables service"
          : `tables.${name} is unbound or escapes direct invocation`,
        member,
      );
      continue;
    }
    if (name === null || LOADED_TABLE_SENSITIVE_PROPS.has(name)) {
      const table = await loadedTableAt(member.expression, recvType);
      if (table === null) {
        markUnknownCollection(member);
        continue;
      }
      if (table) {
        if (name === "byId") {
          await handleByIdResult(member, table);
        } else if (name && TABLES_COLLECTION_METHODS.has(name)) {
          addUnknown(
            "table-rows",
            "collection-access",
            `loaded.${name} reads the entire "${table}" row collection`,
            member,
            table,
          );
        } else {
          addUnknown(
            "table-rows",
            "method-escape",
            name
              ? `loaded.${name} for "${table}" is unbound or escapes direct invocation`
              : `Computed or unbound element access on LoadedTable "${table}"`,
            member,
            table,
          );
        }
        continue;
      }
    }

    const rowTable = await rowTableAt(member.expression, recvType);
    if (rowTable) {
      if (indexed) {
        await analyzeKeyArg(member.argumentExpression, { kind: "table-column", table: rowTable });
      } else {
        const column = member.name.text;
        const meta = ensureTableMeta(index.knownTables, rowTable);
        const nonNull = await checker.getNonNullableType(recvType);
        if (meta.columns.has(column) || (await checker.getPropertyOfType(nonNull, column))) {
          const { start, end, loc } = locOf(member.name);
          recordSite(
            { kind: "table-column", table: rowTable, column },
            "confirmed",
            display,
            start,
            end,
            loc,
          );
        }
      }
      continue;
    }

    if (name !== null) {
      if (
        !consumedTableRefArgs.has(unwrapOuterParensAndSatisfies(member, ast)) &&
        !isObviouslyPrimitiveType(recvType) &&
        !isInTypePosition(member, ast)
      )
        valueAccesses.push(member);
    } else {
      const receiver = await recvType.getSymbol();
      if (receiver && receiver.flags & asyncApi.SymbolFlags.Module) {
        const setMessage = await checker.getMemberInModuleExports(receiver, "setMessage");
        if (setMessage && (await isSetMessageSymbol(checker, setMessage))) {
          addUnknown(
            "messages",
            "method-escape",
            "Computed or unbound element access on module exporting setMessage",
            member,
          );
        }
        await reportModuleUse(receiver, member.expression);
      }
    }
  }

  // Stage 3: Dot access, literal indexing and import() can all select or expose the same export.
  if (valueAccesses.length) {
    const targets = await valueSymbols(checker, valueAccesses);
    for (const [i, target] of targets.entries()) {
      checkAborted();
      if (!target) continue;
      const node = valueAccesses[i]!;
      if (await isSetMessageSymbol(checker, target)) {
        addUnknown(
          "messages",
          "method-escape",
          "setMessage is unbound or escapes direct invocation",
          node,
        );
      } else if (target.flags & asyncApi.SymbolFlags.Module) {
        await reportModuleUse(target, node);
      } else {
        await reportTableValue(target, node);
      }
    }
  }

  // Stage 4: Analyze ObjectBindingPatterns
  for (const pattern of bindingPatterns) {
    checkAborted();
    const targetType = await getTypeOfNode(pattern);
    if (!targetType || asyncApi.isErrorType(targetType)) continue;

    const isI18n = await isI18nType(checker, targetType);
    const isText = !isI18n && (await isTextApiType(checker, targetType));
    const isTables = !isI18n && !isText && (await isTablesServiceType(checker, targetType));
    const source = ast.isVariableDeclaration(pattern.parent)
      ? (pattern.parent.initializer ?? pattern)
      : pattern;
    const loadedTable =
      !isI18n && !isText && !isTables
        ? await loadedTableAt(source, await getTypeOfNode(source))
        : null;
    const rowTable =
      !isI18n && !isText && !isTables && !loadedTable ? await rowTableAt(source, targetType) : null;

    if (!isI18n && !isText && !isTables && !loadedTable && !rowTable) continue;

    for (const element of pattern.elements) {
      if (element.dotDotDotToken) {
        if (isI18n || isText) {
          addUnknown(
            "messages",
            "method-escape",
            "Rest destructuring escapes i18n/TextApi methods",
            element,
          );
        } else if (isTables) {
          addUnknown(
            "table-rows",
            "method-escape",
            "Rest destructuring escapes Tables methods",
            element,
          );
        } else if (loadedTable) {
          addUnknown(
            "table-rows",
            "method-escape",
            `Rest destructuring escapes LoadedTable "${loadedTable}"`,
            element,
            loadedTable,
          );
        } else if (rowTable) {
          addUnknown(
            "table-columns",
            "dynamic-property",
            `Rest destructuring reads unknown columns of "${rowTable}"`,
            element,
            rowTable,
          );
        }
        continue;
      }

      const propNode = element.propertyName ?? element.name;
      if (!propNode) continue;
      if (ast.isComputedPropertyName(propNode)) {
        if (isI18n || isText) {
          addUnknown(
            "messages",
            "method-escape",
            "Computed destructuring on i18n/TextApi",
            element,
          );
        } else if (isTables) {
          addUnknown("table-rows", "method-escape", "Computed destructuring on Tables", element);
        } else if (loadedTable) {
          addUnknown(
            "table-rows",
            "method-escape",
            `Computed destructuring on LoadedTable "${loadedTable}"`,
            element,
            loadedTable,
          );
        } else if (rowTable) {
          await analyzeKeyArg(propNode.expression, { kind: "table-column", table: rowTable });
        }
        continue;
      }

      const propName = ast.isIdentifier(propNode)
        ? propNode.text
        : ast.isStringLiteral(propNode) || ast.isNoSubstitutionTemplateLiteral(propNode)
          ? propNode.text
          : null;
      if (propName === null) continue;

      if (isI18n && I18N_SENSITIVE_PROPS.has(propName)) {
        let isSafeLocalBoundCall = false;
        const boundCallArgs: TsExpression[] = [];
        if (
          pattern.parent &&
          isConstBindingDecl(pattern.parent) &&
          !isExportedVariableDecl(pattern.parent) &&
          !element.initializer &&
          element.name &&
          ast.isIdentifier(element.name)
        ) {
          const localSym = await checker.getSymbolAtLocation(element.name);
          if (localSym) {
            const handles = await checker.getReferencesToSymbolInFile(loaded.fileName, localSym);
            let escaped = false;
            for (const handle of handles) {
              const refNode = await handle.resolve();
              if (!refNode) {
                escaped = true;
                break;
              }
              if (refNode.parent && ast.isExportSpecifier(refNode.parent)) {
                const spec = refNode.parent;
                const exportDecl = spec.parent?.parent;
                const isTypeOnlyExport =
                  spec.isTypeOnly ||
                  (exportDecl !== undefined &&
                    ast.isExportDeclaration(exportDecl) &&
                    exportDecl.isTypeOnly);
                if (isTypeOnlyExport) continue;
                escaped = true;
                break;
              }
              if (isInTypePosition(refNode, ast) || isDeclarationName(refNode, ast)) continue;
              const outer = unwrapOuterParensAndSatisfies(refNode, ast);
              if (
                outer.parent &&
                ast.isCallExpression(outer.parent) &&
                outer.parent.expression === outer
              ) {
                const arg0 = outer.parent.arguments[0];
                if (arg0) boundCallArgs.push(arg0);
                continue;
              }
              escaped = true;
              break;
            }
            isSafeLocalBoundCall = !escaped;
          }
        }
        if (isSafeLocalBoundCall) {
          for (const arg0 of boundCallArgs) {
            await analyzeKeyArg(arg0, { kind: "message" });
          }
        } else {
          addUnknown(
            "messages",
            "method-escape",
            `Destructuring "${propName}" unbinds i18n method`,
            element,
          );
        }
      } else if (isText && propName === "message") {
        addUnknown(
          "messages",
          "method-escape",
          'Destructuring "message" unbinds TextApi.message',
          element,
        );
      } else if (isTables && TABLES_METHODS.has(propName) && !TABLES_SAFE_METHODS.has(propName)) {
        addUnknown(
          "table-rows",
          "method-escape",
          `Destructuring "${propName}" unbinds Tables method`,
          element,
        );
      } else if (loadedTable && LOADED_TABLE_SENSITIVE_PROPS.has(propName)) {
        addUnknown(
          "table-rows",
          TABLES_COLLECTION_METHODS.has(propName) ? "collection-access" : "method-escape",
          `Destructuring "${propName}" from LoadedTable "${loadedTable}"`,
          element,
          loadedTable,
        );
      } else if (rowTable) {
        const nonNullRow = (await checker.getNonNullableType(targetType)) ?? targetType;
        const propSym = await checker.getPropertyOfType(nonNullRow, propName);
        const meta = ensureTableMeta(index.knownTables, rowTable);
        if (meta.columns.has(propName) || propSym) {
          const { start, end, loc } = locOf(propNode);
          recordSite(
            { kind: "table-column", table: rowTable, column: propName },
            "confirmed",
            display,
            start,
            end,
            loc,
          );
        }
      }
    }
  }

  // Stage 5: Instance & Identifier Escape Guards
  const { checkInstanceEscape } = createEscapeGuardChecker({
    tsApi,
    checker,
    state,
    toDisplayPath,
    classifiers,
    provenance,
    getTypeOfNode,
    addUnknown,
  });

  for (const callExpr of instanceExprCandidates) {
    checkAborted();
    await checkInstanceEscape(callExpr);
  }

  const memberInstanceCandidates: TsExpression[] = [];
  for (const member of members) {
    if (isInTypePosition(member, ast)) continue;
    if (consumedCalleeNodes.has(member) || consumedByIdExprs.has(member)) continue;
    const outer = unwrapOuterParensAndSatisfies(member, ast);
    const parent = outer.parent;
    if (!parent) continue;
    if (
      (ast.isPropertyAccessExpression(parent) || ast.isElementAccessExpression(parent)) &&
      parent.expression === outer
    ) {
      continue;
    }
    if (
      ast.isBinaryExpression(parent) &&
      parent.left === outer &&
      ast.isAssignmentOperator(parent.operatorToken.kind)
    ) {
      continue;
    }
    memberInstanceCandidates.push(member);
  }
  const uncachedMembers = memberInstanceCandidates.filter((m) => !nodeTypeMap.has(m));
  if (uncachedMembers.length > 0) {
    const memberTypes = await checker.getTypeAtLocation(uncachedMembers);
    for (let i = 0; i < uncachedMembers.length; i++) {
      const t = memberTypes[i];
      if (t) nodeTypeMap.set(uncachedMembers[i]!, t);
    }
  }
  for (const member of memberInstanceCandidates) {
    checkAborted();
    await checkInstanceEscape(member);
  }

  const filteredIdentifiers: TsNode[] = [];
  for (const idNode of identifiers) {
    if (isInTypePosition(idNode, ast) || isDeclarationName(idNode, ast)) continue;
    if (consumedCalleeNodes.has(idNode)) continue;
    const outer = unwrapOuterParensAndSatisfies(idNode, ast);
    if (consumedTableRefArgs.has(outer) || consumedTableRefArgs.has(idNode)) continue;
    filteredIdentifiers.push(idNode);
  }

  if (filteredIdentifiers.length > 0) {
    const idSyms = await valueSymbols(checker, filteredIdentifiers);
    type IdSymKind = "setMessage" | "tableValue" | "module" | "instance" | "maybeNarrowed" | "none";
    const symKindByTarget = new Map<TsSymbol, IdSymKind>();
    const targetsNeedingType: TsSymbol[] = [];
    for (const target of new Set(idSyms)) {
      if (!target) continue;
      if (await isSetMessageSymbol(checker, target)) {
        symKindByTarget.set(target, "setMessage");
      } else if (state.tableIdsSymbols.has(target) || state.tableRefSymbols.has(target)) {
        symKindByTarget.set(target, "tableValue");
      } else if (target.flags & asyncApi.SymbolFlags.Module) {
        symKindByTarget.set(target, "module");
      } else if ((target.flags & asyncApi.SymbolFlags.Class) !== 0) {
        symKindByTarget.set(target, "none");
      } else {
        targetsNeedingType.push(target);
      }
    }
    if (targetsNeedingType.length > 0) {
      const targetTypes = await checker.getTypeOfSymbol(targetsNeedingType);
      await Promise.all(
        targetsNeedingType.map(async (target, idx) => {
          const symType = targetTypes[idx];
          if (!symType || isObviouslyPrimitiveType(symType)) {
            symKindByTarget.set(target, "none");
            return;
          }
          if (
            asyncApi.isErrorType(symType) ||
            (symType.flags &
              (asyncApi.TypeFlags.Any |
                asyncApi.TypeFlags.Unknown |
                asyncApi.TypeFlags.TypeParameter)) !==
              0
          ) {
            symKindByTarget.set(target, "maybeNarrowed");
            return;
          }
          if (await isTableRefType(checker, symType)) {
            symKindByTarget.set(target, "maybeNarrowed");
            return;
          }
          if (
            (await isI18nType(checker, symType)) ||
            (await isTextApiType(checker, symType)) ||
            (await isTablesServiceType(checker, symType)) ||
            Boolean((await resolveLoadedTables(checker, symType))?.tables.length) ||
            Boolean(await resolveServiceHolderInfo(checker, symType))
          ) {
            symKindByTarget.set(target, "instance");
            return;
          }
          if (asyncApi.isUnionType(symType)) {
            const nonNull = await unwrapNullableType(checker, symType);
            if (nonNull && asyncApi.isUnionType(nonNull)) {
              symKindByTarget.set(target, "maybeNarrowed");
              return;
            }
          }
          symKindByTarget.set(target, "none");
        }),
      );
    }

    for (let i = 0; i < filteredIdentifiers.length; i++) {
      checkAborted();
      const idNode = filteredIdentifiers[i]!;
      const target = idSyms[i];
      if (!target) continue;
      const kind = symKindByTarget.get(target) ?? "maybeNarrowed";
      if (kind === "none") continue;

      const outer = unwrapOuterParensAndSatisfies(idNode, ast);
      const outerParent = outer.parent;
      if (
        outerParent &&
        (ast.isExpressionStatement(outerParent) ||
          (ast.isVoidExpression(outerParent) &&
            outerParent.parent &&
            ast.isExpressionStatement(outerParent.parent)))
      ) {
        continue;
      }

      if (kind === "setMessage") {
        if (!(idNode.parent && consumedCalleeNodes.has(idNode.parent))) {
          addUnknown(
            "messages",
            "method-escape",
            "setMessage is unbound or escapes direct invocation",
            idNode,
          );
        }
        continue;
      }

      if ((kind === "module" || kind === "tableValue") && ast.isExportAssignment(outerParent))
        continue;
      if (kind === "tableValue") {
        await reportTableValue(target, idNode);
        continue;
      }
      if (kind === "module") {
        await reportModuleUse(target, idNode);
        continue;
      }

      if (kind === "maybeNarrowed") {
        const idType = await getTypeOfNode(idNode);
        if (idType && (await isTableRefType(checker, idType))) {
          if (await isConsumedTableRef(idNode)) continue;
          const sources = await resolveTableSources(checker, idNode);
          for (const table of new Set(sources?.map((s) => s.name) ?? [undefined])) {
            addUnknown(
              "table-rows",
              "table-escape",
              `Table descriptor${table ? ` "${table}"` : ""} escapes direct Tables API call`,
              idNode,
              table,
            );
          }
          continue;
        }
      }

      await checkInstanceEscape(idNode);
    }
  }

  // The checker can collapse two ID unions with identical sets of literals. Only
  // consult the original annotation when the type no longer carries the aliases.
  const contextualAnnotation = async (value: TsNode) => {
    const parent = value.parent;
    if (ast.isVariableOrPropertyDeclaration(parent) || ast.isArrowFunction(parent))
      return parent.type;
    if (ast.isReturnStatement(parent)) {
      return ast.findAncestor(parent, ast.isFunctionLikeDeclaration)?.type;
    }
    if (ast.isCallExpression(parent)) {
      const signature = await checker.getResolvedSignature(parent);
      const declaration = await signature.declaration?.resolve();
      if (declaration && ast.isSignatureDeclaration(declaration)) {
        const position = parent.arguments.findIndex((arg) => arg === value);
        return declaration.parameters[position]?.type;
      }
    }
    return undefined;
  };
  const literalTargets = async (type: TsType | undefined, site: TsNode) => {
    const tables = new Set<string>();
    let message = false;
    const addSymbol = (symbol: TsSymbol | undefined) => {
      if (!symbol) return false;
      const owners = state.rowIdAliasSymbols.get(symbol);
      if (owners) {
        for (const table of owners) tables.add(table);
        return true;
      }
      if (!state.messageKeyAliasSymbols.has(symbol)) return false;
      message = true;
      return true;
    };
    const inspectAnnotation = async (node: TsTypeNode): Promise<void> => {
      if (ast.isParenthesizedTypeNode(node)) return inspectAnnotation(node.type);
      if (ast.isUnionTypeNode(node)) {
        for (const member of node.types) await inspectAnnotation(member);
      } else if (ast.isTypeReferenceNode(node)) {
        const symbol = await checker.getSymbolAtLocation(node.typeName);
        if (symbol) addSymbol((await followAlias(checker, symbol)) ?? symbol);
      }
    };
    if (ast.isTypeNode(site)) await inspectAnnotation(site);
    const visit = async (part: TsType): Promise<void> => {
      if (asyncApi.isErrorType(part)) return;
      const alias = await part.getAliasSymbol();
      if (addSymbol(alias)) return;
      if (asyncApi.isIndexType(part)) {
        const target = await (await part.getTarget()).getSymbol();
        if (target && state.messageParamsMapSymbols.has(target)) message = true;
      } else if (asyncApi.isUnionType(part)) {
        const origin = await part.getOrigin();
        if (!origin) {
          const declaration = alias?.declarations[0];
          if (declaration && ast.isTypeAliasDeclaration.Handle(declaration)) {
            const node = await declaration.resolve();
            if (node) await inspectAnnotation(node.type);
          } else if (part === type && !ast.isTypeNode(site)) {
            const annotation = await contextualAnnotation(site);
            if (annotation) await inspectAnnotation(annotation);
          }
        }
        const source = origin && asyncApi.isUnionType(origin) ? origin : part;
        for (const member of await source.getTypes()) await visit(member);
      }
    };
    if (type) await visit(type);
    return { message, tables };
  };

  // Stage 6: Top-level explicit type assertions
  for (const assertion of assertions) {
    checkAborted();
    const { message, tables } = await literalTargets(
      await getTypeOfNode(assertion),
      assertion.type,
    );
    if (message) {
      addUnknown(
        "messages",
        "type-assertion",
        "Explicit type assertion to MessageKey/MessageKeyFor prevents closed coverage",
        assertion,
      );
    }
    for (const table of tables) {
      addUnknown(
        "table-rows",
        "type-assertion",
        `Explicit type assertion to table "${table}" ID prevents closed coverage`,
        assertion,
        table,
      );
    }
  }

  // Stage 7: Contextual ID and message literals
  if (candidateLiterals.length > 0) {
    const processLiteral = async ({
      lit,
      key,
    }: (typeof candidateLiterals)[number]): Promise<void> => {
      if (ambiguousKeys.has(key)) return;
      const { message, tables } = await literalTargets(await checker.getContextualType(lit), key);
      if (!message && !tables.size) return;
      const { start, end, loc } = locOf(lit);
      const confidence = tables.size + Number(message) === 1 ? "confirmed" : "possible";
      if (message && index.knownMessageKeys.has(lit.text)) {
        recordSite({ kind: "message", key: lit.text }, confidence, display, start, end, loc);
      }
      for (const table of tables) {
        if (!index.knownTables.get(table)?.rowIds.has(lit.text)) continue;
        recordSite(
          { kind: "table-row", table, key: lit.text },
          confidence,
          display,
          start,
          end,
          loc,
        );
      }
    };

    if (env.forEachConcurrent) {
      await env.forEachConcurrent(candidateLiterals, CONTEXTUAL_CONCURRENCY, processLiteral);
    } else {
      await defaultBatchedForEach(
        candidateLiterals,
        CONTEXTUAL_CONCURRENCY,
        checkAborted,
        processLiteral,
      );
    }
  }
}
