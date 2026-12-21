import type {
  TsApiModules,
  TsCallExpression,
  TsChecker,
  TsElementAccessExpression,
  TsExpression,
  TsNode,
  TsObjectBindingPattern,
  TsPropertyAccessExpression,
  TsSymbol,
  TsType,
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
  ensureTableMeta,
  isConstTypeNode,
  isDeclarationName,
  isInTypePosition,
  makeLocator,
  stripDisplayAssertions,
  unwrapOuterParensAndSatisfies,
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
    isTableRefType,
    unwrapNullableType,
    isI18nType,
    isTextApiType,
    isTablesServiceType,
    resolveLoadedTableNameFromType,
    resolveLoadedTableName,
    resolveTableNameFromRefExpr,
    resolveRowTableNameFromType,
    isSetMessageSymbol,
    resolveServiceHolderInfo,
  } = classifiers;
  const {
    isConstBindingDecl,
    isExportedVariableDecl,
    proveClosedValues,
    extractDisplayCandidates,
  } = provenance;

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
  const propAccesses: TsPropertyAccessExpression[] = [];
  const elemAccesses: TsElementAccessExpression[] = [];
  const bindingPatterns: TsObjectBindingPattern[] = [];
  const identifiers: TsNode[] = [];
  const assertions: TsNode[] = [];
  const bareLiterals: TsExpression[] = [];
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
    } else if (ast.isPropertyAccessExpression(node)) {
      propAccesses.push(node);
    } else if (ast.isElementAccessExpression(node)) {
      elemAccesses.push(node);
    } else if (ast.isObjectBindingPattern(node)) {
      bindingPatterns.push(node);
    } else if (ast.isIdentifier(node)) {
      identifiers.push(node);
    } else if (ast.isAsExpression(node) || ast.isTypeAssertion(node)) {
      if (!isConstTypeNode(node.type, ast)) assertions.push(node);
    } else if (ast.isStringLiteral(node) || ast.isNoSubstitutionTemplateLiteral(node)) {
      bareLiterals.push(node);
    }
    node.forEachChild(collect);
  };
  sf.forEachChild(collect);

  const consumedTableRefArgs = new Set<TsNode>();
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
  for (const propAccess of propAccesses) batchTypeNodeSet.add(propAccess.expression);
  for (const elemAccess of elemAccesses) batchTypeNodeSet.add(elemAccess.expression);
  for (const pattern of bindingPatterns) batchTypeNodeSet.add(pattern);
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

  const handleByIdResult = async (byIdExpr: TsNode, table: string): Promise<void> => {
    const outer = unwrapOuterParensAndSatisfies(byIdExpr, ast);
    const parent = outer.parent;
    if (parent && ast.isPropertyAccessExpression(parent) && parent.expression === outer) {
      consumedByIdExprs.add(parent);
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

  // Stage 1: Analyze CallExpressions
  const unconsumedDirectCallees: TsNode[] = [];
  for (const call of calls) {
    checkAborted();
    let callee: TsNode = call.expression;
    while (ast.isParenthesizedExpression(callee)) callee = callee.expression;

    if (ast.isPropertyAccessExpression(callee) || ast.isElementAccessExpression(callee)) {
      const methodName = ast.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ast.isStringLiteral(callee.argumentExpression) ||
            ast.isNoSubstitutionTemplateLiteral(callee.argumentExpression)
          ? callee.argumentExpression.text
          : null;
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
            const table = await resolveTableNameFromRefExpr(checker, refArg);
            if (!table) {
              addUnknown(
                "table-rows",
                "table-escape",
                `tables.${methodName}() called with dynamic or unresolved table descriptor`,
                refArg,
              );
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
          const loadedTable = await resolveLoadedTableName(checker, recvType, callee.expression);
          if (loadedTable) {
            consumedCalleeNodes.add(callee);
            if (TABLES_KEYED_METHODS.has(methodName)) {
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

  // Stage 2: Analyze PropertyAccessExpressions
  const nsPropCandidates: TsPropertyAccessExpression[] = [];
  for (const propAccess of propAccesses) {
    checkAborted();
    const propName = propAccess.name.text;
    const recvType = await getTypeOfNode(propAccess.expression);

    if (!consumedCalleeNodes.has(propAccess)) {
      if (I18N_SENSITIVE_PROPS.has(propName) && (await isI18nType(checker, recvType))) {
        addUnknown(
          "messages",
          "method-escape",
          `i18n.${propName} is unbound or escapes direct invocation`,
          propAccess,
        );
        continue;
      }
      if (propName === "message" && (await isTextApiType(checker, recvType))) {
        addUnknown(
          "messages",
          "method-escape",
          "TextApi.message is unbound or escapes direct invocation",
          propAccess,
        );
        continue;
      }
      if (
        TABLES_METHODS.has(propName) &&
        !TABLES_SAFE_METHODS.has(propName) &&
        (await isTablesServiceType(checker, recvType))
      ) {
        addUnknown(
          "table-rows",
          "method-escape",
          `tables.${propName} is unbound or escapes direct invocation`,
          propAccess,
        );
        continue;
      }
      if (LOADED_TABLE_SENSITIVE_PROPS.has(propName)) {
        const loadedTable = await resolveLoadedTableName(checker, recvType, propAccess.expression);
        if (loadedTable) {
          if (propName === "byId") {
            await handleByIdResult(propAccess, loadedTable);
          } else if (TABLES_COLLECTION_METHODS.has(propName)) {
            addUnknown(
              "table-rows",
              "collection-access",
              `loaded.${propName} reads the entire "${loadedTable}" row collection`,
              propAccess,
              loadedTable,
            );
          } else if (TABLES_KEYED_METHODS.has(propName)) {
            addUnknown(
              "table-rows",
              "method-escape",
              `loaded.${propName} for "${loadedTable}" is unbound or escapes direct invocation`,
              propAccess,
              loadedTable,
            );
          }
          continue;
        }
      }
    }

    if (consumedByIdExprs.has(propAccess)) continue;

    const rowTable = await resolveRowTableNameFromType(checker, recvType);
    if (rowTable) {
      const meta = ensureTableMeta(index.knownTables, rowTable);
      const nonNullRecv = recvType
        ? ((await checker.getNonNullableType(recvType)) ?? recvType)
        : undefined;
      const propSym = nonNullRecv
        ? await checker.getPropertyOfType(nonNullRecv, propName)
        : undefined;
      if (meta.columns.has(propName) || propSym) {
        const { start, end, loc } = locOf(propAccess.name);
        recordSite(
          { kind: "table-column", table: rowTable, column: propName },
          "confirmed",
          display,
          start,
          end,
          loc,
        );
      }
      continue;
    }

    if (
      !consumedCalleeNodes.has(propAccess) &&
      !consumedTableRefArgs.has(propAccess) &&
      !consumedTableRefArgs.has(unwrapOuterParensAndSatisfies(propAccess, ast)) &&
      !isObviouslyPrimitiveType(recvType) &&
      !isInTypePosition(propAccess, ast)
    ) {
      nsPropCandidates.push(propAccess);
    }
  }

  if (nsPropCandidates.length > 0) {
    const propSyms = await checker.getSymbolAtLocation(nsPropCandidates);
    for (let i = 0; i < nsPropCandidates.length; i++) {
      checkAborted();
      const propAccess = nsPropCandidates[i]!;
      const propSym = propSyms[i];
      if (!propSym) continue;
      const propTarget = (await followAlias(checker, propSym)) ?? propSym;
      if (await isSetMessageSymbol(checker, propTarget)) {
        addUnknown(
          "messages",
          "method-escape",
          "setMessage is unbound or escapes direct invocation",
          propAccess,
        );
        continue;
      }
      const idsTable = state.tableIdsSymbols.get(propTarget);
      if (idsTable) {
        addUnknown(
          "table-rows",
          "collection-access",
          `Table ID list for "${idsTable}" is read directly`,
          propAccess,
          idsTable,
        );
        continue;
      }
      const refTable = state.tableRefSymbols.get(propTarget);
      if (refTable) {
        addUnknown(
          "table-rows",
          "table-escape",
          `Table descriptor "${refTable}" escapes direct Tables API call`,
          propAccess,
          refTable,
        );
      }
    }
  }

  // Stage 3: Analyze ElementAccessExpressions
  for (const elemAccess of elemAccesses) {
    checkAborted();
    if (consumedCalleeNodes.has(elemAccess) || consumedByIdExprs.has(elemAccess)) continue;
    const recvType = await getTypeOfNode(elemAccess.expression);

    if (await isI18nType(checker, recvType)) {
      addUnknown(
        "messages",
        "method-escape",
        "Computed or unbound element access on i18n instance",
        elemAccess,
      );
      continue;
    }
    if (await isTextApiType(checker, recvType)) {
      addUnknown(
        "messages",
        "method-escape",
        "Computed or unbound element access on TextApi instance",
        elemAccess,
      );
      continue;
    }
    if (await isTablesServiceType(checker, recvType)) {
      addUnknown(
        "table-rows",
        "method-escape",
        "Computed or unbound element access on Tables service",
        elemAccess,
      );
      continue;
    }
    const loadedTable = await resolveLoadedTableName(checker, recvType, elemAccess.expression);
    if (loadedTable) {
      addUnknown(
        "table-rows",
        "method-escape",
        `Computed or unbound element access on LoadedTable "${loadedTable}"`,
        elemAccess,
        loadedTable,
      );
      continue;
    }

    const recvSym = await checker.getSymbolAtLocation(elemAccess.expression);
    const recvTarget = recvSym ? await followAlias(checker, recvSym) : null;
    if (recvTarget && (recvTarget.flags & asyncApi.SymbolFlags.Module) !== 0) {
      const setMsgMember = await checker.getMemberInModuleExports(recvTarget, "setMessage");
      if (setMsgMember && (await isSetMessageSymbol(checker, setMsgMember))) {
        addUnknown(
          "messages",
          "method-escape",
          "Computed or unbound element access on module exporting setMessage",
          elemAccess,
        );
        continue;
      }
      const exportsMap = await recvTarget.getExports();
      for (const expSym of exportsMap.values()) {
        const expTarget = (await followAlias(checker, expSym)) ?? expSym;
        const refTable = state.tableRefSymbols.get(expTarget);
        const idsTable = state.tableIdsSymbols.get(expTarget);
        if (refTable || idsTable) {
          addUnknown(
            "table-rows",
            "table-escape",
            `Computed or unbound element access on module exporting table "${refTable ?? idsTable}"`,
            elemAccess,
            refTable ?? idsTable,
          );
        }
      }
    }

    const rowTable = await resolveRowTableNameFromType(checker, recvType);
    if (rowTable) {
      await analyzeKeyArg(elemAccess.argumentExpression, {
        kind: "table-column",
        table: rowTable,
      });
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
    const loadedTable =
      !isI18n && !isText && !isTables ? await resolveLoadedTableName(checker, targetType) : null;
    const rowTable =
      !isI18n && !isText && !isTables && !loadedTable
        ? await resolveRowTableNameFromType(checker, targetType)
        : null;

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
  for (const member of [...propAccesses, ...elemAccesses]) {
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
    const idSyms = await checker.getSymbolAtLocation(filteredIdentifiers);
    const uniqueRawSyms = new Set<TsSymbol>();
    for (const s of idSyms) {
      if (s) uniqueRawSyms.add(s);
    }
    const targetBySym = new Map<TsSymbol, TsSymbol>();
    await Promise.all(
      [...uniqueRawSyms].map(async (sym) => {
        const target = (await followAlias(checker, sym)) ?? sym;
        targetBySym.set(sym, target);
      }),
    );

    type IdSymKind = "setMessage" | "tableIds" | "tableRef" | "instance" | "maybeNarrowed" | "none";
    const symKindByTarget = new Map<TsSymbol, IdSymKind>();
    const targetsNeedingType: TsSymbol[] = [];
    for (const target of new Set(targetBySym.values())) {
      if (await isSetMessageSymbol(checker, target)) {
        symKindByTarget.set(target, "setMessage");
      } else if (state.tableIdsSymbols.has(target)) {
        symKindByTarget.set(target, "tableIds");
      } else if (state.tableRefSymbols.has(target)) {
        symKindByTarget.set(target, "tableRef");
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
            symKindByTarget.set(target, "tableRef");
            return;
          }
          if (
            (await isI18nType(checker, symType)) ||
            (await isTextApiType(checker, symType)) ||
            (await isTablesServiceType(checker, symType)) ||
            Boolean(await resolveLoadedTableNameFromType(checker, symType)) ||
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
      const sym = idSyms[i];
      if (!sym) continue;
      const target = targetBySym.get(sym) ?? sym;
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

      if (kind === "tableIds") {
        const idsTable = state.tableIdsSymbols.get(target)!;
        addUnknown(
          "table-rows",
          "collection-access",
          `Table ID list for "${idsTable}" is read directly`,
          idNode,
          idsTable,
        );
        continue;
      }

      if (kind === "tableRef") {
        const refTable =
          state.tableRefSymbols.get(target) ??
          (await resolveTableNameFromRefExpr(checker, idNode)) ??
          undefined;
        addUnknown(
          "table-rows",
          "table-escape",
          `Table descriptor${refTable ? ` "${refTable}"` : ""} escapes direct Tables API call`,
          idNode,
          refTable,
        );
        continue;
      }

      if (kind === "maybeNarrowed") {
        const idType = await getTypeOfNode(idNode);
        if (idType && (await isTableRefType(checker, idType))) {
          const table = (await resolveTableNameFromRefExpr(checker, idNode)) ?? undefined;
          addUnknown(
            "table-rows",
            "table-escape",
            `Table descriptor${table ? ` "${table}"` : ""} escapes direct Tables API call`,
            idNode,
            table,
          );
          continue;
        }
      }

      await checkInstanceEscape(idNode);
    }
  }

  // Stage 6: Top-level explicit type assertions
  const classifyTypeForTarget = async (
    type: TsType | undefined,
  ): Promise<
    { readonly kind: "message" } | { readonly kind: "table-row"; readonly table: string } | null
  > => {
    if (!type || asyncApi.isErrorType(type)) return null;
    const alias = await type.getAliasSymbol();
    if (alias) {
      const table = state.rowIdAliasSymbols.get(alias);
      if (table) return { kind: "table-row", table };
      if (state.messageKeyAliasSymbols.has(alias)) return { kind: "message" };
    }
    if (asyncApi.isIndexType(type)) {
      const target = await type.getTarget();
      const targetSym = await target.getSymbol();
      if (targetSym && state.messageParamsMapSymbols.has(targetSym)) {
        return { kind: "message" };
      }
    }
    if (asyncApi.isUnionType(type)) {
      const members = await type.getTypes();
      if (members) {
        for (const member of members) {
          if ((member.flags & (asyncApi.TypeFlags.Undefined | asyncApi.TypeFlags.Null)) !== 0) {
            continue;
          }
          const sub = await classifyTypeForTarget(member);
          if (sub) return sub;
        }
      }
    }
    return null;
  };

  for (const assertion of assertions) {
    checkAborted();
    let classified:
      { readonly kind: "message" } | { readonly kind: "table-row"; readonly table: string } | null =
      null;
    if (
      (ast.isAsExpression(assertion) || ast.isTypeAssertion(assertion)) &&
      ast.isTypeReferenceNode(assertion.type)
    ) {
      const typeNameSym = await checker.getSymbolAtLocation(assertion.type.typeName);
      if (typeNameSym) {
        const target = (await followAlias(checker, typeNameSym)) ?? typeNameSym;
        const table = state.rowIdAliasSymbols.get(target);
        if (table) classified = { kind: "table-row", table };
        else if (state.messageKeyAliasSymbols.has(target)) classified = { kind: "message" };
      }
    }
    if (!classified) {
      const assertedType = await checker.getTypeAtLocation(assertion);
      classified = await classifyTypeForTarget(assertedType);
    }
    if (!classified) continue;
    if (classified.kind === "message") {
      addUnknown(
        "messages",
        "type-assertion",
        "Explicit type assertion to MessageKey/MessageKeyFor prevents closed coverage",
        assertion,
      );
    } else {
      addUnknown(
        "table-rows",
        "type-assertion",
        `Explicit type assertion to table "${classified.table}" ID prevents closed coverage`,
        assertion,
        classified.table,
      );
    }
  }

  // Stage 7: O(1) pre-screened bare contextual-typed string literals
  const knownAllStrings = new Set<string>(index.knownMessageKeys);
  for (const meta of index.knownTables.values()) {
    for (const id of meta.rowIds) knownAllStrings.add(id);
  }

  if (knownAllStrings.size > 0) {
    const candidateLiterals: TsExpression[] = [];
    for (const lit of bareLiterals) {
      if (!ast.isStringLiteral(lit) && !ast.isNoSubstitutionTemplateLiteral(lit)) continue;
      if (!knownAllStrings.has(lit.text)) continue;
      if (isInTypePosition(lit, ast) || isDeclarationName(lit, ast)) continue;
      const parent = lit.parent;
      if (
        parent &&
        ((ast.isAsExpression(parent) && !isConstTypeNode(parent.type, ast)) ||
          (ast.isTypeAssertion(parent) && !isConstTypeNode(parent.type, ast)))
      ) {
        continue;
      }
      candidateLiterals.push(lit);
    }

    const processLiteral = async (lit: TsExpression): Promise<void> => {
      if (!ast.isStringLiteral(lit) && !ast.isNoSubstitutionTemplateLiteral(lit)) return;
      const ctxType = await checker.getContextualType(lit);
      const classified = await classifyTypeForTarget(ctxType);
      if (!classified) return;
      const { start, end, loc } = locOf(lit);
      if (classified.kind === "message" && index.knownMessageKeys.has(lit.text)) {
        recordSite({ kind: "message", key: lit.text }, "confirmed", display, start, end, loc);
      } else if (
        classified.kind === "table-row" &&
        index.knownTables.get(classified.table)?.rowIds.has(lit.text)
      ) {
        recordSite(
          { kind: "table-row", table: classified.table, key: lit.text },
          "confirmed",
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
