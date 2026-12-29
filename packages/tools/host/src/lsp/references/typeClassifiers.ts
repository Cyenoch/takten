import type {
  TsApiModules,
  TsCallExpression,
  TsChecker,
  TsExpression,
  TsNode,
  TsObjectLiteralExpression,
  TsSymbol,
  TsType,
  TsTypeNode,
  TsVariableDeclaration,
} from "../tsApi";
import {
  CONSTANTS_TABLE_REF_TYPE_NAMES,
  DECODED_TABLE_VIEW_TYPE_NAMES,
  I18N_SERVICE_TYPE_NAMES,
  LOADED_TABLE_SENSITIVE_PROPS,
  LOADED_TABLE_TYPE_NAMES,
  MAPPED_TABLES_FILE,
  SINGLE_KEY_TABLE_REF_TYPE_NAMES,
  TABLES_METHODS,
  TABLES_SERVICE_TYPE_NAMES,
  TABLE_REF_TYPE_NAMES,
  TEXT_API_TYPE_NAMES,
  collectFiniteStringsFromType,
  enclosingChoice,
  ensureTableMeta,
  isDeclarationName,
  isTestSourceFile,
  staticMemberName,
  stripDisplayAssertions,
  unwrapOuterParensAndSatisfies,
  valueBranches,
  type CheckerState,
  type CodeReferenceScanOptions,
  type LoadedFile,
  type ServiceHolderInfo,
  type ServiceScopeEntry,
  type SnapshotMetadata,
  type TableCandidates,
  type TableSource,
} from "./constants";
import { makePathMatcher } from "./tsconfig";

const TABLE_FACTORIES = [
  "defineMainTable",
  "defineSubpackageTable",
  "defineMainCompositeTable",
  "defineSubpackageCompositeTable",
  "defineMainGroupedTable",
  "defineSubpackageGroupedTable",
  "defineMainConstantsTable",
  "defineSubpackageConstantsTable",
];
const MEMORY_TABLE_FACTORIES = new Set([...LOADED_TABLE_TYPE_NAMES].map((name) => `create${name}`));

export interface TypeClassifierEnv {
  readonly tsApi: TsApiModules;
  readonly engineDirs: CodeReferenceScanOptions["engineDirs"];
  readonly toDisplayPath: CodeReferenceScanOptions["toDisplayPath"];
  readonly index: SnapshotMetadata;
  readonly getCheckerState: (checker: TsChecker) => CheckerState;
  readonly checkAborted: () => void;
}

export type TypeClassifiers = ReturnType<typeof createTypeClassifiers>;

interface TableBinding {
  readonly symbol: TsSymbol;
  readonly type: TsType;
  readonly name: string;
  readonly descriptor?: TsObjectLiteralExpression;
}

function addOwner<T extends TsType | TsSymbol>(map: WeakMap<T, string[]>, key: T, owner: string) {
  const names = map.get(key);
  if (!names) map.set(key, [owner]);
  else if (!names.includes(owner)) names.push(owner);
}

function mergeCandidates(
  parts: readonly (TableCandidates | undefined)[],
): TableCandidates | undefined {
  if (!parts.some(Boolean)) return undefined;
  return {
    tables: [...new Set(parts.flatMap((part) => part?.tables ?? []))],
    complete: parts.every((part) => part?.complete),
  };
}

export function createTypeClassifiers(env: TypeClassifierEnv) {
  const { tsApi, engineDirs, index, getCheckerState, checkAborted } = env;
  const { ast, async: asyncApi } = tsApi;

  const isI18nFile = makePathMatcher(engineDirs.i18nDirs);
  const isTextFile = makePathMatcher(engineDirs.textDirs);
  const isTablesFile = makePathMatcher(engineDirs.tablesDirs);

  const PRIMITIVE_NON_NULL_TYPE_FLAGS =
    asyncApi.TypeFlags.String |
    asyncApi.TypeFlags.StringLiteral |
    asyncApi.TypeFlags.TemplateLiteral |
    asyncApi.TypeFlags.Number |
    asyncApi.TypeFlags.NumberLiteral |
    asyncApi.TypeFlags.Boolean |
    asyncApi.TypeFlags.BooleanLiteral |
    asyncApi.TypeFlags.BigInt |
    asyncApi.TypeFlags.BigIntLiteral |
    asyncApi.TypeFlags.Void |
    asyncApi.TypeFlags.Undefined |
    asyncApi.TypeFlags.Null |
    asyncApi.TypeFlags.Never |
    asyncApi.TypeFlags.ESSymbol |
    asyncApi.TypeFlags.UniqueESSymbol;

  const isObviouslyPrimitiveType = (type: TsType | undefined): boolean =>
    Boolean(type && (type.flags & ~PRIMITIVE_NON_NULL_TYPE_FLAGS) === 0);

  const followAlias = (checker: TsChecker, symbol: TsSymbol): Promise<TsSymbol | null> => {
    if (
      !(symbol.flags & asyncApi.SymbolFlags.Alias) &&
      symbol.valueDeclaration?.kind !== ast.SyntaxKind.ExportAssignment
    )
      return Promise.resolve(symbol);
    const state = getCheckerState(checker);
    let cached = state.aliasTargetCache.get(symbol);
    if (!cached) {
      cached = (async () => {
        // An export assignment with a wrapped identifier gets a fresh default symbol.
        // Resolve the forwarded value so the consumer still sees the original declaration.
        const seen = new Set<TsSymbol>();
        let target = symbol;
        while (!seen.has(target)) {
          seen.add(target);
          if (target.flags & asyncApi.SymbolFlags.Alias) {
            target = await checker.getAliasedSymbol(target);
            if (await checker.isUnknownSymbol(target)) return null;
          }
          if (target.valueDeclaration?.kind !== ast.SyntaxKind.ExportAssignment) return target;
          const decl = await target.valueDeclaration.resolve();
          if (!decl || !ast.isExportAssignment(decl)) return target;
          const value = inputExpression(decl.expression);
          if (!ast.isIdentifier(value)) return target;
          const forwarded = await checker.getSymbolAtLocation(value);
          if (!forwarded) return null;
          target = forwarded;
        }
        return null;
      })();
      state.aliasTargetCache.set(symbol, cached);
    }
    return cached;
  };

  const symbolMatchesDirs = (symbol: TsSymbol, matcher: (path: string) => boolean): boolean => {
    if (symbol.valueDeclaration && matcher(symbol.valueDeclaration.path)) return true;
    return symbol.declarations.some((d) => matcher(d.path));
  };

  const getTypeSymbolAndAlias = async (
    type: TsType,
  ): Promise<{ readonly sym: TsSymbol | undefined; readonly alias: TsSymbol | undefined }> => {
    const [sym, alias] = await Promise.all([type.getSymbol(), type.getAliasSymbol()]);
    return { sym, alias };
  };

  // A later spread or dynamic key can replace any earlier assignment.
  const finalProperty = (obj: TsObjectLiteralExpression, propName: string) => {
    for (let i = obj.properties.length - 1; i >= 0; i--) {
      const prop = obj.properties[i]!;
      if (ast.isSpreadAssignment(prop)) return null;
      let name = prop.name;
      if (ast.isComputedPropertyName(name)) {
        if (!ast.isNumericOrStringLikeLiteral(name.expression)) return null;
        name = name.expression;
      }
      if (name.text !== propName) continue;
      if (ast.isPropertyAssignment(prop)) return prop.initializer;
      if (ast.isShorthandPropertyAssignment(prop) && ast.isIdentifier(prop.name)) return prop.name;
      return null;
    }
    return null;
  };

  const inputExpression = (value: TsExpression) => {
    let inner = stripDisplayAssertions(value, ast);
    while (ast.isSatisfiesExpression(inner)) inner = stripDisplayAssertions(inner.expression, ast);
    return inner;
  };

  const literalTableName = async (checker: TsChecker, type: TsType): Promise<string | null> => {
    const prop = await checker.getPropertyOfType(type, "name");
    const name = prop && (await checker.getTypeOfSymbol(prop));
    return name && asyncApi.isStringLiteralType(name) ? String(name.value) : null;
  };

  const isConstBindingDecl = (decl: TsNode): decl is TsVariableDeclaration =>
    ast.isVariableDeclaration(decl) &&
    Boolean(decl.parent) &&
    ast.isVariableDeclarationList(decl.parent) &&
    (decl.parent.flags & ast.NodeFlags.Const) !== 0;

  const isExportedVariableDecl = (decl: TsNode): boolean => {
    const stmt = decl.parent?.parent;
    if (!stmt || !ast.isVariableStatement(stmt)) return false;
    return Boolean(stmt.modifiers?.some((m) => m.kind === ast.SyntaxKind.ExportKeyword));
  };

  const tableMethod = async (checker: TsChecker, call: TsCallExpression) => {
    let callee = call.expression;
    while (ast.isParenthesizedExpression(callee)) callee = callee.expression;
    if (!ast.isPropertyAccessExpression(callee) && !ast.isElementAccessExpression(callee))
      return null;
    const method = staticMemberName(callee, ast);
    if (!method || !TABLES_METHODS.has(method)) return null;
    const receiver = await checker.getTypeAtLocation(callee.expression);
    return (await isTablesServiceType(checker, receiver)) ? method : null;
  };

  // Shorthand properties and static index accesses have a different symbol location than a
  // bare identifier. Resolve the value on the input side, before a projection changes its type.
  const valueSymbols = async (checker: TsChecker, expressions: readonly TsNode[]) => {
    const locations = expressions.map((expr) => {
      if (ast.isElementAccessExpression(expr)) return expr.argumentExpression;
      if (ast.isCallExpression(expr) && expr.expression.kind === ast.SyntaxKind.ImportKeyword)
        return expr.arguments[0] ?? expr;
      return expr;
    });
    const symbols = await checker.getSymbolAtLocation(locations);
    return Promise.all(
      symbols.map(async (symbol, i) => {
        const node = expressions[i]!;
        const value =
          node.parent && ast.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? await checker.getShorthandAssignmentValueSymbol(node.parent)
            : symbol;
        return value && ((await followAlias(checker, value)) ?? value);
      }),
    );
  };

  const bindingKey = (element: import("typescript/ast").BindingElement) => {
    const key = element.propertyName ?? element.name;
    return key &&
      !element.dotDotDotToken &&
      (ast.isIdentifier(key) || ast.isStringLiteralLikeNode(key))
      ? key.text
      : null;
  };

  const moduleValues = async (checker: TsChecker, root: TsSymbol, use: TsNode) => {
    const state = getCheckerState(checker);
    const values = new Set<TsSymbol>();
    // A direct member has its own resolved symbol. A forwarded import promise exposes the
    // whole module to its consumer when it resolves.
    let value = unwrapOuterParensAndSatisfies(use, ast);
    const deferred =
      ast.isCallExpression(value) && value.expression.kind === ast.SyntaxKind.ImportKeyword;
    const awaited = deferred && ast.isAwaitExpression(value.parent);
    if (awaited) value = unwrapOuterParensAndSatisfies(value.parent, ast);
    const parent = value.parent;
    if (
      (!deferred || awaited) &&
      (ast.isPropertyAccessExpression(parent) || ast.isElementAccessExpression(parent)) &&
      parent.expression === value &&
      staticMemberName(parent, ast) !== null
    )
      return values;
    const keys =
      ast.isVariableDeclaration(parent) && ast.isObjectBindingPattern(parent.name)
        ? parent.name.elements.map(bindingKey)
        : undefined;
    const seen = new Set<TsSymbol>();
    const visit = async (module: TsSymbol): Promise<void> => {
      if (seen.has(module)) return;
      checkAborted();
      seen.add(module);
      const path = module.valueDeclaration && env.toDisplayPath(module.valueDeclaration.path);
      if (!path || !(state.programUserFiles.has(path) || state.programGeneratedFiles.has(path)))
        return;
      // getExportsOfModule includes export-star forwards, unlike Symbol.getExports().
      for (const exp of await checker.getExportsOfModule(module)) {
        if (module === root && keys && !keys.includes(null) && !keys.includes(exp.name)) continue;
        if (
          exp.flags & asyncApi.SymbolFlags.Alias &&
          ((await checker.getSymbolFlags(exp, true)) & asyncApi.SymbolFlags.Value) === 0
        )
          continue;
        const target = await followAlias(checker, exp);
        if (!target) continue;
        if (target.flags & asyncApi.SymbolFlags.Module) await visit(target);
        else values.add(target);
      }
    };
    await visit(root);
    return values;
  };

  // An alias is local to this module only if every use stays in a fixed binding or
  // reaches the descriptor argument of a Tables call. Other uses can mutate the object.
  const isTableArgument = async (file: LoadedFile, node: TsNode) => {
    const checker = file.project.checker;
    const pending = [node];
    const seen = new Set<TsNode>();
    let consumed = false;
    while (pending.length) {
      checkAborted();
      const value = enclosingChoice(pending.pop()!, ast);
      if (seen.has(value)) continue;
      seen.add(value);
      const parent = value.parent;
      if (
        ast.isCallExpression(parent) &&
        parent.arguments[0] === value &&
        (await tableMethod(checker, parent))
      ) {
        consumed = true;
        continue;
      }
      if (
        !isConstBindingDecl(parent) ||
        !ast.isIdentifier(parent.name) ||
        isExportedVariableDecl(parent) ||
        !ast.isExternalModule(file.sf)
      )
        return false;
      const symbol = await checker.getSymbolAtLocation(parent.name);
      if (!symbol) return false;
      for (const handle of await checker.getReferencesToSymbolInFile(file.fileName, symbol)) {
        const ref = await handle.resolve();
        if (!ref) return false;
        if (ref !== parent.name) pending.push(ref);
      }
    }
    return consumed;
  };

  // Prove mutable objects before any file emits sites. Imports can pass an entire namespace
  // around, so a proof confined to references in the declaration file is insufficient.
  const excludeEscapedDescriptors = async (
    state: CheckerState,
    pending: Map<TsSymbol, TableBinding>,
  ) => {
    const { checker } = state;
    for (const file of state.programUserFiles.values()) {
      const { sf, display } = file;
      if (pending.size === 0) break;
      if (isTestSourceFile(display)) continue;
      checkAborted();
      const uses: TsNode[] = [];
      const visit = (node: TsNode): void => {
        if (ast.isTypeNode(node) || ast.isImportDeclaration(node) || ast.isExportDeclaration(node))
          return;
        if (
          (ast.isIdentifier(node) && !isDeclarationName(node, ast)) ||
          ast.isPropertyAccessExpression(node) ||
          (ast.isElementAccessExpression(node) && staticMemberName(node, ast) !== null) ||
          (ast.isCallExpression(node) && node.expression.kind === ast.SyntaxKind.ImportKeyword)
        ) {
          uses.push(node);
        }
        node.forEachChild(visit);
      };
      sf.forEachChild(visit);
      if (!uses.length) continue;
      const targets = await valueSymbols(checker, uses);
      for (const [i, target] of targets.entries()) {
        if (!target) continue;
        const outer = unwrapOuterParensAndSatisfies(uses[i]!, ast);
        const parent = outer.parent;
        if (ast.isExpressionStatement(parent) || ast.isVoidExpression(parent)) continue;
        if (ast.isExportAssignment(parent) && ast.isIdentifier(uses[i]!)) continue;
        if (pending.has(target)) {
          if (!(await isTableArgument(file, outer))) pending.delete(target);
        } else if (target.flags & asyncApi.SymbolFlags.Module) {
          for (const value of await moduleValues(checker, target, outer)) pending.delete(value);
        }
      }
    }
  };

  const indexGeneratedMessages = async (loaded: LoadedFile): Promise<void> => {
    const { sf, project } = loaded;
    const checker = project.checker;
    const state = getCheckerState(checker);
    const visit = async (node: TsNode): Promise<void> => {
      if (ast.isInterfaceDeclaration(node) && node.name.text === "MessageParamsMap") {
        const sym = await checker.getSymbolAtLocation(node.name);
        if (sym) {
          state.messageParamsMapSymbols.add(sym);
          const declared = await checker.getDeclaredTypeOfSymbol(sym);
          const props = await checker.getPropertiesOfType(declared);
          for (const prop of props) index.knownMessageKeys.add(prop.name);
        }
      } else if (
        ast.isTypeAliasDeclaration(node) &&
        (node.name.text === "MessageKey" || node.name.text === "MessageKeyFor")
      ) {
        const sym = await checker.getSymbolAtLocation(node.name);
        if (sym) state.messageKeyAliasSymbols.add(sym);
      }
    };
    const nodes: TsNode[] = [];
    sf.forEachChild((n) => {
      nodes.push(n);
    });
    for (const node of nodes) await visit(node);
  };

  const registerTable = async (state: CheckerState, binding: TableBinding): Promise<void> => {
    const { checker } = state;
    const { symbol, name: tableName, type: refType, descriptor } = binding;
    // A generated ID type belongs to its declaring table, even if another descriptor uses it.
    const ownsIds = (value: TsSymbol) => {
      const file = value.valueDeclaration ?? value.declarations[0];
      const path = file && env.toDisplayPath(file.path);
      return (
        !path ||
        !state.programGeneratedFiles.has(path) ||
        file.path === symbol.valueDeclaration?.path
      );
    };
    const meta = ensureTableMeta(index.knownTables, tableName);

    if (asyncApi.isTypeReference(refType)) {
      const refInfo = await getTypeSymbolAndAlias(refType);
      const refTypeName = refInfo.sym?.name ?? refInfo.alias?.name;
      const typeArgs = await checker.getTypeArguments(refType);
      const idType = typeArgs[0];
      const rowType = typeArgs[1];
      if (idType) {
        if (refTypeName && CONSTANTS_TABLE_REF_TYPE_NAMES.has(refTypeName)) {
          if ((idType.flags & asyncApi.TypeFlags.Object) !== 0) {
            const valProps = await checker.getPropertiesOfType(idType);
            for (const prop of valProps) meta.rowIds.add(prop.name);
          }
        } else {
          const idAlias = await idType.getAliasSymbol();
          if (
            idAlias &&
            refTypeName &&
            SINGLE_KEY_TABLE_REF_TYPE_NAMES.has(refTypeName) &&
            ownsIds(idAlias)
          ) {
            addOwner(state.rowIdAliasSymbols, idAlias, tableName);
          }
          const ids = await collectFiniteStringsFromType(idType, tsApi);
          if (ids) for (const id of ids) meta.rowIds.add(id);
        }
      }
      if (
        rowType &&
        (rowType.flags & (asyncApi.TypeFlags.Any | asyncApi.TypeFlags.Unknown)) === 0
      ) {
        // The checker interns each instantiation. A symbol such as Pick is shared by all of them.
        addOwner(state.rowTypeTables, rowType, tableName);
        const props = await checker.getPropertiesOfType(rowType);
        for (const prop of props) meta.columns.add(prop.name);
      }
    }

    // Generated lists are rebuilt with their CSV. Handwritten lists must still match the
    // entire table when the runtime validates the descriptor, even for a single get().
    const file = symbol.valueDeclaration && env.toDisplayPath(symbol.valueDeclaration.path);
    const generated = file && state.programGeneratedFiles.has(file);
    const keys =
      descriptor &&
      (await checker.getPropertiesOfType(refType)).find((prop) =>
        ["ids", "expectedIds", "keys", "expectedKeys"].includes(prop.name),
      );
    const value = descriptor && keys && finalProperty(descriptor, keys.name);
    const list = value && inputExpression(value);
    if (generated && list && ast.isIdentifier(list)) {
      const [target] = await valueSymbols(checker, [list]);
      if (target) addOwner(state.tableIdsSymbols, target, tableName);
    }
    const literal = list && ast.isArrayLiteralExpression(list);
    if (!generated && literal) state.declaredKeyLists.set(list, tableName);
    const dynamicKeys =
      !generated && !literal && (keys || asyncApi.isUnionType(refType))
        ? keys?.name === "expectedIds" || keys?.name === "expectedKeys"
          ? "subpackage"
          : "main"
        : undefined;
    state.tableRefSymbols.set(symbol, { name: tableName, dynamicKeys });
  };

  const isTableRefType = (checker: TsChecker, rawType: TsType): Promise<boolean> => {
    if (isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(false);
    }
    const state = getCheckerState(checker);
    let cached = state.tableRefTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = (await checker.getNonNullableType(rawType)) ?? rawType;
        if (isObviouslyPrimitiveType(type) || asyncApi.isErrorType(type)) return false;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        return Boolean(
          (sym && TABLE_REF_TYPE_NAMES.has(sym.name)) ||
          (alias && TABLE_REF_TYPE_NAMES.has(alias.name)),
        );
      })();
      state.tableRefTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  // The controlled mapper declares the tuple and its RowMap through the same imported namespace.
  const indexMappedIds = async (state: CheckerState, { sf }: LoadedFile) => {
    const namespace = (type: TsTypeNode | undefined) => {
      const name = type && ast.isTypeReferenceNode(type) && type.typeName;
      return name && ast.isQualifiedName(name) && ast.isIdentifier(name.left)
        ? name.left.text
        : null;
    };
    const names = new Map<string, string>();
    for (const stmt of sf.statements) {
      if (!ast.isInterfaceDeclaration(stmt) || stmt.name.text !== "TablesRowMap") continue;
      for (const member of stmt.members) {
        if (!ast.isPropertySignatureDeclaration(member) || !ast.isStringLiteral(member.name))
          continue;
        const prefix = namespace(member.type);
        if (prefix) names.set(prefix, member.name.text);
      }
    }
    for (const stmt of sf.statements) {
      if (!ast.isVariableStatement(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        const prefix = namespace(decl.type);
        const table = prefix && names.get(prefix);
        if (!table) continue;
        const symbol = await state.checker.getSymbolAtLocation(decl.name);
        if (symbol) addOwner(state.tableIdsSymbols, symbol, table);
      }
    }
  };

  const indexTableDeclarationsInFile = async (
    loaded: LoadedFile,
    pending: Map<TsSymbol, TableBinding>,
  ): Promise<void> => {
    const { sf, project, display } = loaded;
    const checker = project.checker;
    const state = getCheckerState(checker);
    const mapped = display === MAPPED_TABLES_FILE;
    if (mapped) await indexMappedIds(state, loaded);

    const candidate = (decl: TsVariableDeclaration) => {
      if (!ast.isIdentifier(decl.name)) return;
      const id = decl.name;
      // Only the controlled mapper declares a table by its export name alone.
      if (!decl.initializer) return mapped ? { id, name: id.text } : undefined;
      const init = inputExpression(decl.initializer);
      const call = ast.isCallExpression(init) ? init : undefined;
      const arg = call ? call.arguments[0] : init;
      const descriptor = arg && inputExpression(arg);
      if (!descriptor || !ast.isObjectLiteralExpression(descriptor)) return;
      const property = finalProperty(descriptor, "name");
      const name = property && inputExpression(property);
      if (!name || !ast.isStringLiteralLikeNode(name) || !name.text) return;
      return { id, name: name.text, descriptor, call };
    };
    const declarations: NonNullable<ReturnType<typeof candidate>>[] = [];
    const walk = (node: TsNode): void => {
      if (isConstBindingDecl(node)) {
        const entry = candidate(node);
        if (entry) declarations.push(entry);
      }
      node.forEachChild(walk);
    };
    sf.forEachChild(walk);
    if (!declarations.length) return;

    const ids = declarations.map(({ id }) => id);
    const [types, symbols] = await Promise.all([
      checker.getTypeAtLocation(ids),
      checker.getSymbolAtLocation(ids),
    ]);
    for (const [i, decl] of declarations.entries()) {
      const symbol = symbols[i];
      let type = types[i]!;
      // TableRef only exposes properties common to its variants. Match the actual initializer
      // against the declared alternatives before looking up the row type or required key list.
      const initializer = decl.call ?? decl.descriptor;
      if (initializer && asyncApi.isUnionType(type)) {
        const actual = await checker.getTypeAtLocation(initializer);
        const matches = [];
        for (const variant of await type.getTypes()) {
          if (await checker.isTypeAssignableTo(actual, variant)) matches.push(variant);
        }
        if (matches.length === 1) type = matches[0]!;
      }
      if (!symbol || !(await isTableRefType(checker, type))) continue;
      const binding = { symbol, type, name: decl.name, descriptor: decl.descriptor };
      if (decl.call) {
        const [factory] = await valueSymbols(checker, [decl.call.expression]);
        if (
          !factory ||
          !TABLE_FACTORIES.includes(factory.name) ||
          !symbolMatchesDirs(factory, isTablesFile)
        )
          continue;
      }
      if (decl.descriptor && !decl.call) {
        state.tableRefSymbols.set(symbol, null);
        pending.set(symbol, binding);
      } else {
        await registerTable(state, binding);
      }
    }
  };

  const unwrapNullableType = async (
    checker: TsChecker,
    type: TsType | undefined,
  ): Promise<TsType | undefined> => {
    if (!type || asyncApi.isErrorType(type)) return undefined;
    const nonNull = (await checker.getNonNullableType(type)) ?? type;
    if (asyncApi.isErrorType(nonNull) || (nonNull.flags & asyncApi.TypeFlags.Never) !== 0) {
      return undefined;
    }
    return nonNull;
  };

  const isMemberOwnedBy = async (
    prop: TsSymbol | undefined,
    dirMatcher: (path: string) => boolean,
    allowedOwners: ReadonlySet<string>,
  ): Promise<boolean> => {
    if (!prop || !symbolMatchesDirs(prop, dirMatcher)) return false;
    const parent = await prop.getParent();
    if (parent?.name) return allowedOwners.has(parent.name);
    const handles = prop.valueDeclaration ? [prop.valueDeclaration] : prop.declarations;
    for (const declHandle of handles) {
      const decl = await declHandle.resolve();
      const owner = decl?.parent;
      const ownerName =
        owner && (ast.isInterfaceDeclaration(owner) || ast.isClassDeclaration(owner))
          ? owner.name?.text
          : undefined;
      if (ownerName && allowedOwners.has(ownerName)) return true;
    }
    return false;
  };

  const isI18nType = (checker: TsChecker, rawType: TsType | undefined): Promise<boolean> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(false);
    }
    const state = getCheckerState(checker);
    let cached = state.i18nTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = await unwrapNullableType(checker, rawType);
        if (!type || isObviouslyPrimitiveType(type)) return false;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        const name = sym?.name ?? alias?.name;
        const [tProp, msgProp] = await Promise.all([
          checker.getPropertyOfType(type, "t"),
          checker.getPropertyOfType(type, "message"),
        ]);
        // Recognize projected I18n types (e.g. `Pick<I18n, "message">`) when owned by `@takten/i18n` service interfaces.
        if (
          engineDirs.i18nDirs.length > 0 &&
          ((await isMemberOwnedBy(tProp, isI18nFile, I18N_SERVICE_TYPE_NAMES)) ||
            (await isMemberOwnedBy(msgProp, isI18nFile, I18N_SERVICE_TYPE_NAMES)))
        ) {
          return true;
        }
        if (!name || !I18N_SERVICE_TYPE_NAMES.has(name)) return false;
        if (!tProp || !msgProp) return false;
        if (engineDirs.i18nDirs.length > 0 && sym && symbolMatchesDirs(sym, isI18nFile)) {
          return true;
        }
        return name === "I18n";
      })();
      state.i18nTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  const isTextApiType = (checker: TsChecker, rawType: TsType | undefined): Promise<boolean> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(false);
    }
    const state = getCheckerState(checker);
    let cached = state.textApiTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = await unwrapNullableType(checker, rawType);
        if (!type || isObviouslyPrimitiveType(type)) return false;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        const name = sym?.name ?? alias?.name;
        const msgProp = await checker.getPropertyOfType(type, "message");
        if (!msgProp) return false;
        // Recognize projected TextApi types (e.g. `Pick<TextApi, "message">`) when owned by `@takten/text` service interfaces.
        if (
          engineDirs.textDirs.length > 0 &&
          (await isMemberOwnedBy(msgProp, isTextFile, TEXT_API_TYPE_NAMES))
        ) {
          return true;
        }
        if (!name || !TEXT_API_TYPE_NAMES.has(name)) return false;
        if (engineDirs.textDirs.length > 0 && sym && symbolMatchesDirs(sym, isTextFile)) {
          return true;
        }
        return name === "TextApi";
      })();
      state.textApiTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  const isTablesServiceType = (
    checker: TsChecker,
    rawType: TsType | undefined,
  ): Promise<boolean> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(false);
    }
    const state = getCheckerState(checker);
    let cached = state.tablesServiceTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = await unwrapNullableType(checker, rawType);
        if (!type || isObviouslyPrimitiveType(type)) return false;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        const name = sym?.name ?? alias?.name;
        if (
          name &&
          (LOADED_TABLE_TYPE_NAMES.has(name) || DECODED_TABLE_VIEW_TYPE_NAMES.has(name))
        ) {
          return false;
        }
        const [getProp, byIdProp] = await Promise.all([
          checker.getPropertyOfType(type, "get"),
          checker.getPropertyOfType(type, "byId"),
        ]);
        if (
          engineDirs.tablesDirs.length > 0 &&
          ((await isMemberOwnedBy(getProp, isTablesFile, TABLES_SERVICE_TYPE_NAMES)) ||
            (await isMemberOwnedBy(byIdProp, isTablesFile, TABLES_SERVICE_TYPE_NAMES)))
        ) {
          return true;
        }
        if (!name || !TABLES_SERVICE_TYPE_NAMES.has(name)) return false;
        return Boolean(getProp && byIdProp);
      })();
      state.tablesServiceTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  const resolveLoadedTableType = (
    checker: TsChecker,
    rawType: TsType | undefined,
  ): Promise<TableCandidates | undefined> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(undefined);
    }
    const state = getCheckerState(checker);
    let cached = state.loadedTableTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = await unwrapNullableType(checker, rawType);
        if (!type || isObviouslyPrimitiveType(type)) return undefined;
        if (asyncApi.isUnionType(type)) {
          const variants = await type.getTypes();
          return mergeCandidates(
            await Promise.all(variants.map((t) => resolveLoadedTableType(checker, t))),
          );
        }
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        const name = sym?.name ?? alias?.name;
        if (!name || !LOADED_TABLE_TYPE_NAMES.has(name)) return undefined;

        const table = await literalTableName(checker, type);
        if (table) {
          ensureTableMeta(index.knownTables, table);
          return { tables: [table], complete: true };
        }
        const tables = new Set<string>();
        let complete = true;
        if (asyncApi.isTypeReference(type)) {
          const args = await checker.getTypeArguments(type);
          const row = args[1];
          const variants =
            row && asyncApi.isUnionType(row) && !state.rowTypeTables.has(row)
              ? await row.getTypes()
              : [row];
          for (const variant of variants) {
            const owners = await resolveRowTables(checker, variant);
            if (!owners && variants.length > 1) complete = false;
            for (const owner of owners ?? []) tables.add(owner);
          }
          if (name === "LoadedTable") {
            const idAlias = args[0] ? await args[0].getAliasSymbol() : undefined;
            const idOwners = idAlias && state.rowIdAliasSymbols.get(idAlias);
            for (const owner of idOwners ?? []) tables.add(owner);
          }
        }
        return { tables: [...tables], complete: complete && tables.size > 0 };
      })();
      state.loadedTableTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  // Follow the values that can reach a use. The checker can collapse a conditional to just
  // one of two structurally compatible types, even when the two tables have different names.
  const tableOrigins = async (checker: TsChecker, expr: TsNode) => {
    const state = getCheckerState(checker);
    const pending = [expr];
    const seen = new Set<TsNode>();
    const origins: (TableSource | TsNode)[] = [];
    while (pending.length) {
      checkAborted();
      const next = pending.pop()!;
      const node = ast.isExpression(next) ? inputExpression(next) : next;
      if (seen.has(node)) continue;
      seen.add(node);
      const branches = valueBranches(node, ast);
      if (branches) {
        pending.push(...branches);
        continue;
      }
      if (
        !ast.isIdentifier(node) &&
        !ast.isPropertyAccessExpression(node) &&
        !(ast.isElementAccessExpression(node) && staticMemberName(node, ast) !== null)
      ) {
        origins.push(node);
        continue;
      }
      const [target] = await valueSymbols(checker, [node]);
      if (target && state.tableRefSymbols.has(target)) {
        origins.push(state.tableRefSymbols.get(target) ?? node);
        continue;
      }
      const decl = await target?.valueDeclaration?.resolve();
      if (decl && isConstBindingDecl(decl) && decl.initializer) {
        pending.push(decl.initializer);
        continue;
      }
      if (
        decl &&
        ast.isBindingElement(decl) &&
        ast.isObjectBindingPattern(decl.parent) &&
        !decl.initializer
      ) {
        const owner = decl.parent.parent;
        const key = bindingKey(decl);
        if (key && isConstBindingDecl(owner) && owner.initializer) {
          const type = await checker.getTypeAtLocation(owner.initializer);
          const prop = await checker.getPropertyOfType(type, key);
          const original = prop && (await followAlias(checker, prop));
          if (original && state.tableRefSymbols.has(original)) {
            origins.push(state.tableRefSymbols.get(original) ?? node);
            continue;
          }
          origins.push(decl);
          continue;
        }
      }
      origins.push(node);
    }
    return origins;
  };

  const resolveTableSources = async (checker: TsChecker, expr: TsNode) => {
    const sources: TableSource[] = [];
    for (const origin of await tableOrigins(checker, expr)) {
      if ("kind" in origin) {
        const type = await checker.getTypeAtLocation(origin);
        if (isObviouslyPrimitiveType(type)) continue;
        return undefined;
      }
      sources.push(origin);
    }
    return sources.length ? sources : undefined;
  };

  const refCandidates = async (checker: TsChecker, ref: TsNode) => {
    const sources = await resolveTableSources(checker, ref);
    return sources && { tables: sources.map((source) => source.name), complete: true };
  };

  const loadedOrigins = async (checker: TsChecker, expr: TsNode, rawType?: TsType) => {
    const origins = await tableOrigins(checker, expr);
    const choices: (TableCandidates | undefined)[] = [];
    for (const origin of origins) {
      if (!("kind" in origin)) {
        choices.push(undefined);
        continue;
      }
      // A choice of Effects can occur before the yield. Use the yielded type only
      // as a fallback when the underlying loader is opaque (e.g. a parameter).
      const operand =
        (ast.isYieldExpression(origin) || ast.isAwaitExpression(origin)) && origin.expression;
      const producers = operand ? await tableOrigins(checker, operand) : [origin];
      for (const producer of producers) {
        if ("kind" in producer && ast.isCallExpression(producer)) {
          if (producer.arguments[0] && (await tableMethod(checker, producer)) === "load") {
            choices.push(await refCandidates(checker, producer.arguments[0]));
            continue;
          }
          const [factory] = await valueSymbols(checker, [producer.expression]);
          if (
            factory &&
            MEMORY_TABLE_FACTORIES.has(factory.name) &&
            symbolMatchesDirs(factory, isTablesFile)
          ) {
            choices.push(undefined);
            continue;
          }
          // An opaque call's inferred result can represent only one of its return paths.
          choices.push(undefined);
        }
        const type = origin === expr && rawType ? rawType : await checker.getTypeAtLocation(origin);
        if (isObviouslyPrimitiveType(type)) continue;
        if (producers.length > 1) choices.push(undefined);
        choices.push(await resolveLoadedTableType(checker, type));
      }
    }
    return mergeCandidates(choices);
  };

  const resolveLoadedTables = async (
    checker: TsChecker,
    rawType: TsType | undefined,
    expr?: TsNode,
  ) => {
    const loaded = await resolveLoadedTableType(checker, rawType);
    if (!expr) return loaded;
    // A projected member can lose its loaded type at the selection itself.
    if (!loaded && !(ast.isExpression(expr) && valueBranches(inputExpression(expr), ast)))
      return undefined;
    return loadedOrigins(checker, expr, rawType);
  };

  const projectedTables = async (checker: TsChecker, expression: TsNode) => {
    const sources: (TableCandidates | undefined)[] = [];
    for (const value of await tableOrigins(checker, expression)) {
      if (!("kind" in value)) continue;
      if (
        ast.isCallExpression(value) &&
        value.arguments[0] &&
        (await tableMethod(checker, value))
      ) {
        sources.push(await refCandidates(checker, value.arguments[0]));
        continue;
      }
      let key: string | null = null;
      let receiver: TsNode | undefined;
      if (ast.isPropertyAccessExpression(value) || ast.isElementAccessExpression(value)) {
        key = staticMemberName(value, ast);
        receiver = value.expression;
      } else if (ast.isBindingElement(value) && ast.isVariableDeclaration(value.parent.parent)) {
        key = bindingKey(value);
        receiver = value.parent.parent.initializer;
      }
      sources.push(
        key && LOADED_TABLE_SENSITIVE_PROPS.has(key) && receiver
          ? await loadedOrigins(checker, receiver)
          : undefined,
      );
    }
    return mergeCandidates(sources);
  };

  const resolveRowTables = (
    checker: TsChecker,
    rawType: TsType | undefined,
  ): Promise<readonly string[] | undefined> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(undefined);
    }
    const state = getCheckerState(checker);
    let cached = state.rowTableNameCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = asyncApi.isObjectType(rawType)
          ? rawType
          : await checker.getNonNullableType(rawType);
        if (isObviouslyPrimitiveType(type) || asyncApi.isErrorType(type)) return undefined;
        const owners = state.rowTypeTables.get(type);
        if (owners) return owners;
        const alias = await type.getAliasSymbol();
        if (alias?.name === "Readonly") {
          const aliasArgs = await type.getAliasTypeArguments();
          if (aliasArgs[0]) return resolveRowTables(checker, aliasArgs[0]);
        }
        return undefined;
      })();
      state.rowTableNameCache.set(rawType.id, cached);
    }
    return cached;
  };

  const isSetMessageSymbol = (checker: TsChecker, symbol: TsSymbol): Promise<boolean> => {
    if ((symbol.flags & asyncApi.SymbolFlags.Alias) === 0 && symbol.name !== "setMessage") {
      return Promise.resolve(false);
    }
    const state = getCheckerState(checker);
    let cached = state.setMessageSymCache.get(symbol);
    if (!cached) {
      cached = (async () => {
        const target = await followAlias(checker, symbol);
        if (!target || target.name !== "setMessage") return false;
        if (engineDirs.textDirs.length > 0) {
          return symbolMatchesDirs(target, isTextFile);
        }
        return true;
      })();
      state.setMessageSymCache.set(symbol, cached);
    }
    return cached;
  };

  const mergeServiceEntries = (entries: readonly ServiceScopeEntry[]): ServiceScopeEntry[] => {
    let hasMessages = false;
    let hasAllTables = false;
    const tables = new Set<string>();
    for (const entry of entries) {
      if (entry.scope === "messages") {
        hasMessages = true;
      } else if (entry.table !== undefined) {
        tables.add(entry.table);
      } else {
        hasAllTables = true;
      }
    }
    const merged: ServiceScopeEntry[] = [];
    if (hasMessages) merged.push({ scope: "messages" });
    if (hasAllTables) {
      merged.push({ scope: "table-rows" });
    } else {
      for (const table of [...tables].sort()) {
        merged.push({ scope: "table-rows", table });
      }
    }
    return merged;
  };

  const hasParameterPropertyModifier = (
    param: import("typescript/ast").ParameterDeclaration,
  ): boolean =>
    Boolean(
      param.modifiers?.some(
        (m) =>
          m.kind === ast.SyntaxKind.PublicKeyword ||
          m.kind === ast.SyntaxKind.PrivateKeyword ||
          m.kind === ast.SyntaxKind.ProtectedKeyword ||
          m.kind === ast.SyntaxKind.ReadonlyKeyword,
      ),
    );

  const classifyDirectServiceEntries = async (
    checker: TsChecker,
    rawType: TsType,
  ): Promise<readonly ServiceScopeEntry[]> => {
    if (isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) return [];
    if ((await isI18nType(checker, rawType)) || (await isTextApiType(checker, rawType))) {
      return [{ scope: "messages" }];
    }
    if (await isTablesServiceType(checker, rawType)) {
      return [{ scope: "table-rows" }];
    }
    const loaded = await resolveLoadedTableType(checker, rawType);
    return loaded?.tables.map((table) => ({ scope: "table-rows", table })) ?? [];
  };

  const indexClassServiceHolders = async (checkerStates: Iterable<CheckerState>): Promise<void> => {
    for (const state of checkerStates) {
      checkAborted();
      const { checker } = state;
      interface ClassRecord {
        readonly sym: TsSymbol;
        readonly fieldNodes: TsNode[];
        readonly baseTypeNodes: TsNode[];
        entries: ServiceScopeEntry[];
      }
      const classRecords: ClassRecord[] = [];
      const seenClassSyms = new Set<TsSymbol>();
      const nodesForBatch: TsNode[] = [];

      for (const loaded of state.programUserFiles.values()) {
        checkAborted();
        if (!loaded.sf.text.includes("class")) continue;
        const classNodes: import("typescript/ast").ClassDeclaration[] = [];
        const collectClasses = (node: TsNode): void => {
          if (ast.isClassDeclaration(node) && node.name) {
            if (!node.modifiers?.some((m) => m.kind === ast.SyntaxKind.DeclareKeyword)) {
              classNodes.push(node);
            }
          }
          node.forEachChild(collectClasses);
        };
        loaded.sf.forEachChild(collectClasses);

        for (const classNode of classNodes) {
          const classSym = await checker.getSymbolAtLocation(classNode.name!);
          if (!classSym || seenClassSyms.has(classSym)) continue;

          const fieldNodes: TsNode[] = [];
          for (const member of classNode.members) {
            if (ast.isPropertyDeclaration(member)) {
              if (
                ast.isPrivateIdentifier(member.name) ||
                member.modifiers?.some((m) => m.kind === ast.SyntaxKind.StaticKeyword)
              ) {
                continue;
              }
              fieldNodes.push(member);
              nodesForBatch.push(member);
            } else if (ast.isConstructorDeclaration(member) && member.body !== undefined) {
              for (const param of member.parameters) {
                if (hasParameterPropertyModifier(param)) {
                  fieldNodes.push(param);
                  nodesForBatch.push(param);
                }
              }
            }
          }

          const baseTypeNodes: TsNode[] = [];
          if (classNode.heritageClauses) {
            for (const clause of classNode.heritageClauses) {
              if (clause.token !== ast.SyntaxKind.ExtendsKeyword) continue;
              for (const exprWithTypeArgs of clause.types) {
                baseTypeNodes.push(exprWithTypeArgs);
                nodesForBatch.push(exprWithTypeArgs);
              }
            }
          }

          if (fieldNodes.length === 0 && baseTypeNodes.length === 0) continue;
          seenClassSyms.add(classSym);
          classRecords.push({ sym: classSym, fieldNodes, baseTypeNodes, entries: [] });
        }
      }

      if (classRecords.length === 0 || nodesForBatch.length === 0) continue;
      const batchTypes = await checker.getTypeAtLocation(nodesForBatch);
      const typeByNode = new Map<TsNode, TsType>();
      for (let i = 0; i < nodesForBatch.length; i++) {
        const t = batchTypes[i];
        if (t) typeByNode.set(nodesForBatch[i]!, t);
      }

      for (const rec of classRecords) {
        const directEntries: ServiceScopeEntry[] = [];
        for (const fieldNode of rec.fieldNodes) {
          const fieldType = typeByNode.get(fieldNode);
          if (!fieldType) continue;
          directEntries.push(...(await classifyDirectServiceEntries(checker, fieldType)));
        }
        if (directEntries.length > 0) {
          rec.entries = mergeServiceEntries(directEntries);
          state.serviceFieldClasses.set(rec.sym, rec.entries);
        }
      }

      // Propagate through `extends` inheritance and transitive non-#private service-holder fields.
      let changed = true;
      while (changed) {
        changed = false;
        for (const rec of classRecords) {
          const inherited: ServiceScopeEntry[] = [...rec.entries];
          for (const depNode of [...rec.fieldNodes, ...rec.baseTypeNodes]) {
            const rawType = typeByNode.get(depNode);
            if (!rawType) continue;
            const unwrapped = await unwrapNullableType(checker, rawType);
            if (!unwrapped || isObviouslyPrimitiveType(unwrapped)) continue;
            const { sym } = await getTypeSymbolAndAlias(unwrapped);
            const depEntries = sym ? state.serviceFieldClasses.get(sym) : undefined;
            if (depEntries) inherited.push(...depEntries);
          }
          const merged = mergeServiceEntries(inherited);
          const prev = state.serviceFieldClasses.get(rec.sym);
          const same =
            prev !== undefined &&
            prev.length === merged.length &&
            prev.every(
              (p, idx) =>
                p.scope === merged[idx]?.scope &&
                (p as { table?: string }).table ===
                  (merged[idx] as { table?: string } | undefined)?.table,
            );
          if (merged.length > 0 && !same) {
            rec.entries = merged;
            state.serviceFieldClasses.set(rec.sym, merged);
            changed = true;
          }
        }
      }

      if (state.serviceFieldClasses.size > 0) {
        const holderSyms = [...state.serviceFieldClasses.keys()];
        const ctorTypes = await checker.getTypeOfSymbol(holderSyms);
        for (const ct of ctorTypes) {
          if (ct) state.serviceHolderCtorTypeIds.add(ct.id);
        }
      }
    }
  };

  const resolveServiceHolderInfo = (
    checker: TsChecker,
    rawType: TsType | undefined,
  ): Promise<ServiceHolderInfo | null> => {
    const state = getCheckerState(checker);
    if (
      state.serviceFieldClasses.size === 0 ||
      !rawType ||
      isObviouslyPrimitiveType(rawType) ||
      asyncApi.isErrorType(rawType)
    ) {
      return Promise.resolve(null);
    }
    let cached = state.serviceHolderTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = await unwrapNullableType(checker, rawType);
        if (
          !type ||
          state.serviceHolderCtorTypeIds.has(type.id) ||
          isObviouslyPrimitiveType(type) ||
          (type.flags &
            (asyncApi.TypeFlags.Any |
              asyncApi.TypeFlags.Unknown |
              asyncApi.TypeFlags.Never |
              asyncApi.TypeFlags.TypeParameter)) !==
            0
        ) {
          return null;
        }
        if (asyncApi.isUnionType(type)) {
          const members = await type.getTypes();
          if (!members || members.length === 0) return null;
          const combined: ServiceScopeEntry[] = [];
          const syms: TsSymbol[] = [];
          for (const member of members) {
            if ((member.flags & (asyncApi.TypeFlags.Undefined | asyncApi.TypeFlags.Null)) !== 0) {
              continue;
            }
            const { sym } = await getTypeSymbolAndAlias(member);
            const entries = sym ? state.serviceFieldClasses.get(sym) : undefined;
            if (!sym || !entries) return null;
            combined.push(...entries);
            syms.push(sym);
          }
          return combined.length > 0
            ? { entries: mergeServiceEntries(combined), syms: [...new Set(syms)] }
            : null;
        }
        const { sym } = await getTypeSymbolAndAlias(type);
        const entries = sym ? state.serviceFieldClasses.get(sym) : undefined;
        return sym && entries ? { entries, syms: [sym] } : null;
      })();
      state.serviceHolderTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  const indexProgramsMetadata = async (checkerStates: Iterable<CheckerState>): Promise<void> => {
    for (const state of checkerStates) {
      checkAborted();
      const genMessages = state.programGeneratedFiles.get(".takten/messages.ts");
      if (genMessages) await indexGeneratedMessages(genMessages);
      const pending = new Map<TsSymbol, TableBinding>();
      for (const path of [".takten/tables.ts", MAPPED_TABLES_FILE]) {
        const genTables = state.programGeneratedFiles.get(path);
        if (genTables) await indexTableDeclarationsInFile(genTables, pending);
      }

      // Also index any user-declared table refs or MessageParamsMap / MessageKey per program.
      for (const loaded of state.programUserFiles.values()) {
        checkAborted();
        if (!genMessages && loaded.sf.text.includes("MessageParamsMap")) {
          await indexGeneratedMessages(loaded);
        }
        await indexTableDeclarationsInFile(loaded, pending);
      }
      await excludeEscapedDescriptors(state, pending);
      for (const binding of pending.values()) await registerTable(state, binding);
    }
  };

  return {
    isObviouslyPrimitiveType,
    followAlias,
    valueSymbols,
    moduleValues,
    symbolMatchesDirs,
    getTypeSymbolAndAlias,
    indexProgramsMetadata,
    isConstBindingDecl,
    isExportedVariableDecl,
    isTableArgument,
    isTableRefType,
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
    indexClassServiceHolders,
    resolveServiceHolderInfo,
  };
}
