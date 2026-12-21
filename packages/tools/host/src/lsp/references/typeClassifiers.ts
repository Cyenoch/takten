import type { TsApiModules, TsChecker, TsExpression, TsNode, TsSymbol, TsType } from "../tsApi";
import {
  CONSTANTS_TABLE_REF_TYPE_NAMES,
  DECODED_TABLE_VIEW_TYPE_NAMES,
  I18N_SERVICE_TYPE_NAMES,
  LOADED_TABLE_TYPE_NAMES,
  SINGLE_KEY_TABLE_REF_TYPE_NAMES,
  TABLES_SERVICE_TYPE_NAMES,
  TABLE_REF_TYPE_NAMES,
  TEXT_API_TYPE_NAMES,
  collectFiniteStringsFromType,
  ensureTableMeta,
  type CheckerState,
  type CodeReferenceScanOptions,
  type LoadedFile,
  type ServiceHolderInfo,
  type ServiceScopeEntry,
  type SnapshotMetadata,
} from "./constants";
import { makePathMatcher } from "./tsconfig";

export interface TypeClassifierEnv {
  readonly tsApi: TsApiModules;
  readonly engineDirs: CodeReferenceScanOptions["engineDirs"];
  readonly index: SnapshotMetadata;
  readonly getCheckerState: (checker: TsChecker) => CheckerState;
  readonly checkAborted: () => void;
}

export type TypeClassifiers = ReturnType<typeof createTypeClassifiers>;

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
    if ((symbol.flags & asyncApi.SymbolFlags.Alias) === 0) return Promise.resolve(symbol);
    const state = getCheckerState(checker);
    let cached = state.aliasTargetCache.get(symbol);
    if (!cached) {
      cached = (async () => {
        const aliased = await checker.getAliasedSymbol(symbol);
        return (await checker.isUnknownSymbol(aliased)) ? null : aliased;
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

  const extractStringPropFromObjectLiteral = (obj: TsNode, propName: string): string | null => {
    if (!ast.isObjectLiteralExpression(obj)) return null;
    for (const prop of obj.properties) {
      if (!ast.isPropertyAssignment(prop)) continue;
      const name = ast.isIdentifier(prop.name)
        ? prop.name.text
        : ast.isStringLiteral(prop.name)
          ? prop.name.text
          : null;
      if (name !== propName) continue;
      if (
        ast.isStringLiteral(prop.initializer) ||
        ast.isNoSubstitutionTemplateLiteral(prop.initializer)
      ) {
        return prop.initializer.text;
      }
    }
    return null;
  };

  const extractIdentifierPropFromObjectLiteral = (obj: TsNode, propName: string): TsNode | null => {
    if (!ast.isObjectLiteralExpression(obj)) return null;
    for (const prop of obj.properties) {
      if (ast.isPropertyAssignment(prop)) {
        const name = ast.isIdentifier(prop.name)
          ? prop.name.text
          : ast.isStringLiteral(prop.name)
            ? prop.name.text
            : null;
        if (name === propName) return prop.initializer;
      } else if (
        ast.isShorthandPropertyAssignment(prop) &&
        ast.isIdentifier(prop.name) &&
        prop.name.text === propName
      ) {
        return prop.name;
      }
    }
    return null;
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

  const registerTableFromTypeAndDecl = async (
    checker: TsChecker,
    varSymbol: TsSymbol,
    refType: TsType,
    initializer: TsExpression | undefined,
  ): Promise<string | null> => {
    const state = getCheckerState(checker);
    let tableName: string | null = null;
    const nameProp = await checker.getPropertyOfType(refType, "name");
    if (nameProp) {
      const nameType = await checker.getTypeOfSymbol(nameProp);
      if (nameType && asyncApi.isStringLiteralType(nameType)) {
        tableName = String(nameType.value);
      }
    }
    if (!tableName && initializer && ast.isCallExpression(initializer)) {
      const arg0 = initializer.arguments[0];
      if (arg0) tableName = extractStringPropFromObjectLiteral(arg0, "name");
    }
    if (!tableName) tableName = varSymbol.name;

    state.tableRefSymbols.set(varSymbol, tableName);
    const meta = ensureTableMeta(index.knownTables, tableName);

    let refTypeName: string | undefined;
    if (asyncApi.isTypeReference(refType)) {
      const refInfo = await getTypeSymbolAndAlias(refType);
      refTypeName = refInfo.alias?.name ?? refInfo.sym?.name;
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
            !state.rowIdAliasSymbols.has(idAlias)
          ) {
            state.rowIdAliasSymbols.set(idAlias, tableName);
          }
          const ids = await collectFiniteStringsFromType(idType, tsApi);
          if (ids) for (const id of ids) meta.rowIds.add(id);
        }
      }
      if (rowType) {
        const { sym: rowSym, alias: rowAlias } = await getTypeSymbolAndAlias(rowType);
        if (rowSym) state.rowTypeSymbols.set(rowSym, tableName);
        if (rowAlias) state.rowTypeSymbols.set(rowAlias, tableName);
        const props = await checker.getPropertiesOfType(rowType);
        for (const prop of props) meta.columns.add(prop.name);
      }
    }

    if (initializer && ast.isCallExpression(initializer)) {
      const arg0 = initializer.arguments[0];
      if (arg0) {
        for (const idsPropName of ["ids", "expectedIds", "keys", "expectedKeys"]) {
          const idsNode = extractIdentifierPropFromObjectLiteral(arg0, idsPropName);
          if (idsNode && ast.isIdentifier(idsNode)) {
            const idsSym = await checker.getSymbolAtLocation(idsNode);
            if (idsSym) {
              const target = (await followAlias(checker, idsSym)) ?? idsSym;
              state.tableIdsSymbols.set(target, tableName);
            }
          }
        }
      }
    }

    return tableName;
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
        const name = alias?.name ?? sym?.name;
        if (!name || !TABLE_REF_TYPE_NAMES.has(name)) {
          return false;
        }
        if (engineDirs.tablesDirs.length === 0) return true;
        // Allow both real `@takten/tables` declarations and project/fixture contracts.
        return Boolean(
          (sym && (symbolMatchesDirs(sym, isTablesFile) || sym.name === name)) ||
          (alias && (symbolMatchesDirs(alias, isTablesFile) || alias.name === name)),
        );
      })();
      state.tableRefTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  const indexTableDeclarationsInFile = async (loaded: LoadedFile): Promise<void> => {
    const { sf, project } = loaded;
    const checker = project.checker;
    const varDecls: TsNode[] = [];
    const walk = (n: TsNode): void => {
      if (ast.isVariableDeclaration(n)) varDecls.push(n);
      n.forEachChild(walk);
    };
    sf.forEachChild(walk);

    for (const decl of varDecls) {
      if (!ast.isVariableDeclaration(decl) || !ast.isIdentifier(decl.name)) continue;
      const varType = await checker.getTypeAtLocation(decl.name);
      if (!varType || !(await isTableRefType(checker, varType))) continue;
      const sym = await checker.getSymbolAtLocation(decl.name);
      if (sym) await registerTableFromTypeAndDecl(checker, sym, varType, decl.initializer);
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

  const resolveLoadedTableNameFromType = (
    checker: TsChecker,
    rawType: TsType | undefined,
  ): Promise<string | null> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(null);
    }
    const state = getCheckerState(checker);
    let cached = state.loadedTableTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = await unwrapNullableType(checker, rawType);
        if (!type || isObviouslyPrimitiveType(type)) return null;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        const name = alias?.name ?? sym?.name;
        if (!name || !LOADED_TABLE_TYPE_NAMES.has(name)) return null;

        const nameProp = await checker.getPropertyOfType(type, "name");
        if (nameProp) {
          const nameType = await checker.getTypeOfSymbol(nameProp);
          if (nameType && asyncApi.isStringLiteralType(nameType)) {
            const table = String(nameType.value);
            ensureTableMeta(index.knownTables, table);
            return table;
          }
        }
        if (asyncApi.isTypeReference(type)) {
          const args = await checker.getTypeArguments(type);
          if (args[1]) {
            const rowInfo = await getTypeSymbolAndAlias(args[1]);
            if (rowInfo.sym && state.rowTypeSymbols.has(rowInfo.sym)) {
              return state.rowTypeSymbols.get(rowInfo.sym)!;
            }
            if (rowInfo.alias && state.rowTypeSymbols.has(rowInfo.alias)) {
              return state.rowTypeSymbols.get(rowInfo.alias)!;
            }
          }
          if (name === "LoadedTable") {
            const idAlias = args[0] ? await args[0].getAliasSymbol() : undefined;
            if (idAlias && state.rowIdAliasSymbols.has(idAlias)) {
              return state.rowIdAliasSymbols.get(idAlias)!;
            }
          }
        }
        return null;
      })();
      state.loadedTableTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  const resolveTableNameFromRefExpr = async (
    checker: TsChecker,
    expr: TsNode,
  ): Promise<string | null> => {
    const state = getCheckerState(checker);
    let inner = expr;
    while (ast.isParenthesizedExpression(inner) || ast.isSatisfiesExpression(inner)) {
      inner = inner.expression;
    }
    if (ast.isIdentifier(inner) || ast.isPropertyAccessExpression(inner)) {
      const sym = await checker.getSymbolAtLocation(inner);
      if (sym) {
        const target = (await followAlias(checker, sym)) ?? sym;
        const cached = state.tableRefSymbols.get(target);
        if (cached) return cached;
      }
    }
    const rawType = await checker.getTypeAtLocation(inner);
    const type = await unwrapNullableType(checker, rawType);
    if (!type || !(await isTableRefType(checker, type))) return null;
    const nameProp = await checker.getPropertyOfType(type, "name");
    if (nameProp) {
      const nameType = await checker.getTypeOfSymbol(nameProp);
      if (nameType && asyncApi.isStringLiteralType(nameType)) {
        const table = String(nameType.value);
        ensureTableMeta(index.knownTables, table);
        return table;
      }
    }
    if (ast.isIdentifier(inner)) {
      const sym = await checker.getSymbolAtLocation(inner);
      if (sym) {
        const target = (await followAlias(checker, sym)) ?? sym;
        const declHandle = target.valueDeclaration ?? target.declarations[0];
        const decl = declHandle ? await declHandle.resolve() : undefined;
        const init = decl && ast.isVariableDeclaration(decl) ? decl.initializer : undefined;
        return registerTableFromTypeAndDecl(checker, target, type, init);
      }
    }
    return null;
  };

  const resolveLoadedTableName = async (
    checker: TsChecker,
    rawType: TsType | undefined,
    expr?: TsNode,
  ): Promise<string | null> => {
    const byType = await resolveLoadedTableNameFromType(checker, rawType);
    if (byType) return byType;
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return null;
    }
    const type = await unwrapNullableType(checker, rawType);
    if (!type) return null;
    const { sym, alias } = await getTypeSymbolAndAlias(type);
    const name = alias?.name ?? sym?.name;
    if (!name || !LOADED_TABLE_TYPE_NAMES.has(name)) return null;

    if (expr && ast.isIdentifier(expr)) {
      const symId = await checker.getSymbolAtLocation(expr);
      const target = symId ? await followAlias(checker, symId) : null;
      const declHandle = target?.valueDeclaration ?? target?.declarations[0];
      const decl = declHandle ? await declHandle.resolve() : undefined;
      if (decl && ast.isVariableDeclaration(decl) && decl.initializer) {
        let init: TsNode = decl.initializer;
        while (
          ast.isParenthesizedExpression(init) ||
          ast.isYieldExpression(init) ||
          ast.isAwaitExpression(init)
        ) {
          if (!init.expression) break;
          init = init.expression;
        }
        if (ast.isCallExpression(init) && init.arguments[0]) {
          const fromArg = await resolveTableNameFromRefExpr(checker, init.arguments[0]);
          if (fromArg) return fromArg;
        }
      }
    }
    return null;
  };

  const resolveRowTableNameFromType = (
    checker: TsChecker,
    rawType: TsType | undefined,
  ): Promise<string | null> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(null);
    }
    const state = getCheckerState(checker);
    let cached = state.rowTableNameCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = (await checker.getNonNullableType(rawType)) ?? rawType;
        if (isObviouslyPrimitiveType(type) || asyncApi.isErrorType(type)) return null;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        if (sym && state.rowTypeSymbols.has(sym)) return state.rowTypeSymbols.get(sym)!;
        if (alias && state.rowTypeSymbols.has(alias)) {
          return state.rowTypeSymbols.get(alias)!;
        }
        if (alias?.name === "Readonly") {
          const aliasArgs = await type.getAliasTypeArguments();
          if (aliasArgs[0]) return resolveRowTableNameFromType(checker, aliasArgs[0]);
        }
        return null;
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

  const classifyDirectServiceEntry = async (
    checker: TsChecker,
    rawType: TsType,
  ): Promise<ServiceScopeEntry | null> => {
    if (isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) return null;
    if ((await isI18nType(checker, rawType)) || (await isTextApiType(checker, rawType))) {
      return { scope: "messages" };
    }
    if (await isTablesServiceType(checker, rawType)) {
      return { scope: "table-rows" };
    }
    const loadedTable = await resolveLoadedTableNameFromType(checker, rawType);
    if (loadedTable) return { scope: "table-rows", table: loadedTable };
    return null;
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
          const entry = await classifyDirectServiceEntry(checker, fieldType);
          if (entry) directEntries.push(entry);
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
      const genTables = state.programGeneratedFiles.get(".takten/tables.ts");
      if (genTables) await indexTableDeclarationsInFile(genTables);

      // Also index any user-declared table refs or MessageParamsMap / MessageKey per program.
      for (const loaded of state.programUserFiles.values()) {
        checkAborted();
        if (!genMessages && loaded.sf.text.includes("MessageParamsMap")) {
          await indexGeneratedMessages(loaded);
        }
        if (
          loaded.sf.text.includes("defineMainTable") ||
          loaded.sf.text.includes("defineSubpackageTable") ||
          loaded.sf.text.includes("defineMainCompositeTable") ||
          loaded.sf.text.includes("defineSubpackageCompositeTable") ||
          loaded.sf.text.includes("defineMainGroupedTable") ||
          loaded.sf.text.includes("defineSubpackageGroupedTable") ||
          loaded.sf.text.includes("defineMainConstantsTable") ||
          loaded.sf.text.includes("defineSubpackageConstantsTable") ||
          loaded.sf.text.includes("TableRef")
        ) {
          await indexTableDeclarationsInFile(loaded);
        }
      }
    }
  };

  return {
    isObviouslyPrimitiveType,
    followAlias,
    symbolMatchesDirs,
    getTypeSymbolAndAlias,
    indexProgramsMetadata,
    registerTableFromTypeAndDecl,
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
    indexClassServiceHolders,
    resolveServiceHolderInfo,
  };
}
