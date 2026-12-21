import type {
  TsApiModules,
  TsCallExpression,
  TsChecker,
  TsExpression,
  TsNode,
  TsSymbol,
  TsType,
} from "../tsApi";
import type { UnknownCodeReason } from "../types";
import {
  WEAKMAP_KEY_METHODS,
  isDeclarationName,
  isInTypePosition,
  unwrapOuterParensAndSatisfies,
  type CheckerState,
  type ServiceScopeEntry,
} from "./constants";
import type { ProvenanceProver } from "./provenance";
import type { TypeClassifiers } from "./typeClassifiers";

export type ServiceKind =
  | "i18n"
  | "text"
  | "tables"
  | { readonly loadedTable: string }
  | {
      readonly holderSyms: ReadonlySet<TsSymbol>;
      readonly holderEntries: readonly ServiceScopeEntry[];
    };

export interface EscapeGuardEnv {
  readonly tsApi: TsApiModules;
  readonly checker: TsChecker;
  readonly state: CheckerState;
  readonly toDisplayPath: (fsPath: string) => string | null;
  readonly classifiers: TypeClassifiers;
  readonly provenance: ProvenanceProver;
  readonly getTypeOfNode: (node: TsNode) => Promise<TsType>;
  readonly addUnknown: (
    scope: UnknownCodeReason["scope"],
    kind: UnknownCodeReason["kind"],
    message: string,
    node: TsNode,
    table?: string,
  ) => void;
}

export function createEscapeGuardChecker(env: EscapeGuardEnv) {
  const {
    tsApi,
    checker,
    state,
    toDisplayPath,
    classifiers,
    provenance,
    getTypeOfNode,
    addUnknown,
  } = env;
  const { ast, async: asyncApi } = tsApi;
  const {
    isObviouslyPrimitiveType,
    followAlias,
    getTypeSymbolAndAlias,
    unwrapNullableType,
    isI18nType,
    isTextApiType,
    isTablesServiceType,
    resolveLoadedTableName,
    resolveServiceHolderInfo,
  } = classifiers;
  const { isConstBindingDecl, sourceFileOfNode, isMutationTarget } = provenance;

  const matchesServiceKind = async (
    type: TsType | undefined,
    serviceKind: ServiceKind,
  ): Promise<boolean> => {
    if (!type || asyncApi.isErrorType(type)) return false;
    if (
      (type.flags &
        (asyncApi.TypeFlags.Any |
          asyncApi.TypeFlags.Unknown |
          asyncApi.TypeFlags.Never |
          asyncApi.TypeFlags.TypeParameter)) !==
      0
    ) {
      return false;
    }
    if (serviceKind === "i18n") return isI18nType(checker, type);
    if (serviceKind === "text") return isTextApiType(checker, type);
    if (serviceKind === "tables") return isTablesServiceType(checker, type);
    if ("loadedTable" in serviceKind) {
      return (await resolveLoadedTableName(checker, type)) === serviceKind.loadedTable;
    }
    const targetInfo = await resolveServiceHolderInfo(checker, type);
    return Boolean(targetInfo && targetInfo.syms.every((s) => serviceKind.holderSyms.has(s)));
  };

  const isImmutableFunctionBinding = (targetSym: TsSymbol, fileName: string): Promise<boolean> => {
    let cached = state.immutableBindingCache.get(targetSym);
    if (!cached) {
      cached = (async (): Promise<boolean> => {
        const handles = await checker.getReferencesToSymbolInFile(fileName, targetSym);
        for (const handle of handles) {
          const refNode = await handle.resolve();
          if (!refNode) return false;
          if (isInTypePosition(refNode, ast) || isDeclarationName(refNode, ast)) continue;
          if (isMutationTarget(refNode)) return false;
        }
        return true;
      })();
      state.immutableBindingCache.set(targetSym, cached);
    }
    return cached;
  };

  const bindingNameHasIdent = (name: TsNode | undefined, target: string): boolean => {
    if (!name) return false;
    if (ast.isIdentifier(name)) return name.text === target;
    if (ast.isObjectBindingPattern(name) || ast.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ast.isBindingElement(el) && bindingNameHasIdent(el.name, target)) return true;
      }
    }
    return false;
  };

  const blockLexicallyShadowsArguments = (block: TsNode): boolean => {
    if (!("statements" in block) || !Array.isArray(block.statements)) return false;
    for (const stmt of block.statements as readonly TsNode[]) {
      if (ast.isVariableStatement(stmt)) {
        if ((stmt.declarationList.flags & (ast.NodeFlags.Let | ast.NodeFlags.Const)) === 0) {
          continue;
        }
        for (const decl of stmt.declarationList.declarations) {
          if (bindingNameHasIdent(decl.name, "arguments")) return true;
        }
      } else if (ast.isFunctionDeclaration(stmt) && stmt.name?.text === "arguments") {
        return true;
      }
    }
    return false;
  };

  const isImplicitArgumentsValueRead = (node: import("typescript/ast").Identifier): boolean => {
    if (node.text !== "arguments") return false;
    if (isInTypePosition(node, ast) || isDeclarationName(node, ast)) return false;
    const parent = node.parent;
    if (!parent) return true;
    if (
      !ast.isShorthandPropertyAssignment(parent) &&
      "name" in parent &&
      (parent as { readonly name?: unknown }).name === node
    ) {
      return false;
    }
    if (
      (ast.isLabeledStatement(parent) ||
        ast.isBreakStatement(parent) ||
        ast.isContinueStatement(parent)) &&
      parent.label === node
    ) {
      return false;
    }
    if (ast.isQualifiedName(parent) && parent.right === node) return false;
    if (ast.isTypeQueryNode(parent)) return false;
    return true;
  };

  const hasImplicitArguments = (
    params: readonly import("typescript/ast").ParameterDeclaration[],
    body: TsNode,
  ): boolean => {
    let found = false;

    const visit = (node: TsNode): void => {
      if (found) return;
      if (ast.isIdentifier(node)) {
        if (isImplicitArgumentsValueRead(node)) found = true;
        return;
      }
      if (
        ast.isFunctionDeclaration(node) ||
        ast.isFunctionExpression(node) ||
        ast.isMethodDeclaration(node) ||
        ast.isGetAccessorDeclaration(node) ||
        ast.isSetAccessorDeclaration(node) ||
        ast.isConstructorDeclaration(node)
      ) {
        if ("name" in node && node.name && ast.isComputedPropertyName(node.name)) {
          visit(node.name.expression);
        }
        return;
      }
      if (ast.isArrowFunction(node)) {
        visitParamsThenBody(node.parameters, node.body);
        return;
      }
      if (ast.isBlock(node) && blockLexicallyShadowsArguments(node)) return;
      if (
        ast.isCatchClause(node) &&
        bindingNameHasIdent(node.variableDeclaration?.name, "arguments")
      ) {
        return;
      }
      node.forEachChild(visit);
    };

    const visitBindingDefaults = (nameNode: TsNode | undefined): void => {
      if (found || !nameNode) return;
      if (ast.isObjectBindingPattern(nameNode) || ast.isArrayBindingPattern(nameNode)) {
        for (const el of nameNode.elements) {
          if (!ast.isBindingElement(el)) continue;
          if (el.propertyName && ast.isComputedPropertyName(el.propertyName)) {
            visit(el.propertyName.expression);
          }
          if (el.initializer) visit(el.initializer);
          visitBindingDefaults(el.name);
        }
      }
    };

    const visitParamsThenBody = (
      fnParams: readonly import("typescript/ast").ParameterDeclaration[],
      fnBody: TsNode,
    ): void => {
      for (const param of fnParams) {
        if (found) return;
        if (param.initializer) visit(param.initializer);
        visitBindingDefaults(param.name);
        if (bindingNameHasIdent(param.name, "arguments")) {
          return;
        }
      }
      visit(fnBody);
    };

    visitParamsThenBody(params, body);
    return found;
  };

  const bodyUsesImplicitArguments = (
    targetSym: TsSymbol,
    params: readonly import("typescript/ast").ParameterDeclaration[],
    body: TsNode,
  ): boolean => {
    const cached = state.implicitArgsBodyCache.get(targetSym);
    if (cached !== undefined) return cached;
    const found = hasImplicitArguments(params, body);
    state.implicitArgsBodyCache.set(targetSym, found);
    return found;
  };

  const resolveStaticCalleeSymbol = async (expr: TsExpression): Promise<TsSymbol | null> => {
    let calleeNode: TsNode = expr;
    while (ast.isParenthesizedExpression(calleeNode)) calleeNode = calleeNode.expression;
    if (ast.isIdentifier(calleeNode)) {
      // Direct static identifier call
    } else if (ast.isPropertyAccessExpression(calleeNode)) {
      if (!ast.isIdentifier(calleeNode.expression)) return null;
      const nsSym = await checker.getSymbolAtLocation(calleeNode.expression);
      if (!nsSym || nsSym.declarations.length !== 1) return null;
      const nsDecl = await nsSym.declarations[0]!.resolve();
      if (!nsDecl || !ast.isNamespaceImport(nsDecl)) return null;
    } else {
      return null;
    }
    const calleeSym = await checker.getSymbolAtLocation(calleeNode);
    return calleeSym ? followAlias(checker, calleeSym) : null;
  };

  const resolveStaticInProgramFunction = async (
    targetSym: TsSymbol,
  ): Promise<{
    readonly parameters: readonly import("typescript/ast").ParameterDeclaration[];
    readonly body: TsNode;
    readonly fileName: string;
  } | null> => {
    if (targetSym.declarations.length === 0) return null;
    let implParameters: readonly import("typescript/ast").ParameterDeclaration[] | null = null;
    let implBody: TsNode | null = null;
    let implFileName: string | null = null;
    if (targetSym.declarations.length === 1) {
      const singleDecl = await targetSym.declarations[0]!.resolve();
      if (!singleDecl) return null;
      if (ast.isFunctionDeclaration(singleDecl)) {
        if (!singleDecl.body) return null;
        const implSf = sourceFileOfNode(singleDecl);
        const implDisplay = implSf ? toDisplayPath(implSf.fileName) : null;
        if (!implDisplay || !state.programUserFiles.has(implDisplay)) return null;
        implFileName = state.programUserFiles.get(implDisplay)!.fileName;
        if (!(await isImmutableFunctionBinding(targetSym, implFileName))) {
          return null;
        }
        implParameters = singleDecl.parameters;
        implBody = singleDecl.body;
      } else if (
        isConstBindingDecl(singleDecl) &&
        ast.isVariableDeclaration(singleDecl) &&
        singleDecl.initializer
      ) {
        const implSf = sourceFileOfNode(singleDecl);
        const implDisplay = implSf ? toDisplayPath(implSf.fileName) : null;
        if (!implDisplay || !state.programUserFiles.has(implDisplay)) return null;
        implFileName = state.programUserFiles.get(implDisplay)!.fileName;
        let init: TsExpression = singleDecl.initializer;
        while (ast.isParenthesizedExpression(init)) init = init.expression;
        if (!ast.isArrowFunction(init) && !ast.isFunctionExpression(init)) return null;
        if (!init.body) return null;
        implParameters = init.parameters;
        implBody = init.body;
      } else {
        return null;
      }
    } else {
      const resolvedDecls = await Promise.all(targetSym.declarations.map((h) => h.resolve()));
      let implDecl: import("typescript/ast").FunctionDeclaration | null = null;
      for (const decl of resolvedDecls) {
        if (!decl || !ast.isFunctionDeclaration(decl)) return null;
        if (decl.body !== undefined) {
          if (implDecl !== null) return null;
          implDecl = decl;
        }
      }
      if (!implDecl || !implDecl.body) return null;
      const implSf = sourceFileOfNode(implDecl);
      const implDisplay = implSf ? toDisplayPath(implSf.fileName) : null;
      if (!implDisplay || !state.programUserFiles.has(implDisplay)) return null;
      implFileName = state.programUserFiles.get(implDisplay)!.fileName;
      if (!(await isImmutableFunctionBinding(targetSym, implFileName))) {
        return null;
      }
      implParameters = implDecl.parameters;
      implBody = implDecl.body;
    }

    if (!implParameters || !implBody || !implFileName) return null;
    if (bodyUsesImplicitArguments(targetSym, implParameters, implBody)) {
      return null;
    }
    return { parameters: implParameters, body: implBody, fileName: implFileName };
  };

  const collectTopLevelReturnExprs = (body: TsNode): readonly TsExpression[] | null => {
    if (!ast.isBlock(body)) {
      return ast.isExpression(body) ? [body] : null;
    }
    const returns: TsExpression[] = [];
    let hasInvalidReturn = false;
    const walkStmt = (node: TsNode): void => {
      if (hasInvalidReturn) return;
      if (
        ast.isFunctionDeclaration(node) ||
        ast.isFunctionExpression(node) ||
        ast.isArrowFunction(node) ||
        ast.isClassDeclaration(node) ||
        ast.isClassExpression(node)
      ) {
        return;
      }
      if (ast.isReturnStatement(node)) {
        if (!node.expression) {
          hasInvalidReturn = true;
          return;
        }
        returns.push(node.expression);
        return;
      }
      node.forEachChild(walkStmt);
    };
    for (const stmt of body.statements) walkStmt(stmt);
    return hasInvalidReturn || returns.length === 0 ? null : returns;
  };

  const resolveInProgramFactoryReturnedCallables = async (
    targetSym: TsSymbol,
  ): Promise<{
    readonly callables: readonly (
      import("typescript/ast").ArrowFunction | import("typescript/ast").FunctionExpression
    )[];
    readonly fileName: string;
  } | null> => {
    if (targetSym.declarations.length !== 1) return null;
    const singleDecl = await targetSym.declarations[0]!.resolve();
    if (
      !singleDecl ||
      !isConstBindingDecl(singleDecl) ||
      !ast.isVariableDeclaration(singleDecl) ||
      !singleDecl.initializer
    ) {
      return null;
    }
    const declSf = sourceFileOfNode(singleDecl);
    const declDisplay = declSf ? toDisplayPath(declSf.fileName) : null;
    if (!declDisplay || !state.programUserFiles.has(declDisplay)) return null;

    let init: TsExpression = singleDecl.initializer;
    while (ast.isParenthesizedExpression(init)) init = init.expression;
    if (!ast.isCallExpression(init)) return null;

    const factorySig = await checker.getResolvedSignature(init);
    if (!factorySig || (await checker.isUnknownSignature(factorySig))) return null;
    const factorySym = await resolveStaticCalleeSymbol(init.expression);
    if (!factorySym) return null;
    const factoryFn = await resolveStaticInProgramFunction(factorySym);
    if (!factoryFn) return null;

    const returnExprs = collectTopLevelReturnExprs(factoryFn.body);
    if (!returnExprs) return null;
    const callables: (
      import("typescript/ast").ArrowFunction | import("typescript/ast").FunctionExpression
    )[] = [];
    for (const rawRet of returnExprs) {
      let retFn: TsExpression = rawRet;
      while (ast.isParenthesizedExpression(retFn)) retFn = retFn.expression;
      if ((!ast.isArrowFunction(retFn) && !ast.isFunctionExpression(retFn)) || !retFn.body) {
        return null;
      }
      if (hasImplicitArguments(retFn.parameters, retFn.body)) return null;
      callables.push(retFn);
    }
    return { callables, fileName: factoryFn.fileName };
  };

  const resolveInProgramClassConstructor = async (
    targetSym: TsSymbol,
  ): Promise<{
    readonly ctorDecl: import("typescript/ast").ConstructorDeclaration;
    readonly classFileName: string;
  } | null> => {
    if (targetSym.declarations.length === 0) return null;
    const classDeclHandle = targetSym.valueDeclaration ?? targetSym.declarations[0];
    const classDecl = classDeclHandle ? await classDeclHandle.resolve() : undefined;
    if (
      !classDecl ||
      !ast.isClassDeclaration(classDecl) ||
      !classDecl.name ||
      classDecl.modifiers?.some((m) => m.kind === ast.SyntaxKind.DeclareKeyword)
    ) {
      return null;
    }
    const classSf = sourceFileOfNode(classDecl);
    const classDisplay = classSf ? toDisplayPath(classSf.fileName) : null;
    if (!classDisplay || !state.programUserFiles.has(classDisplay)) return null;
    const classFileName = state.programUserFiles.get(classDisplay)!.fileName;
    if (!(await isImmutableFunctionBinding(targetSym, classFileName))) return null;

    let concreteCtor: import("typescript/ast").ConstructorDeclaration | null = null;
    for (const member of classDecl.members) {
      if (ast.isConstructorDeclaration(member) && member.body !== undefined) {
        if (concreteCtor !== null) return null;
        concreteCtor = member;
      }
    }
    if (!concreteCtor || !concreteCtor.body) return null;
    if (bodyUsesImplicitArguments(targetSym, concreteCtor.parameters, concreteCtor.body)) {
      return null;
    }
    return { ctorDecl: concreteCtor, classFileName };
  };

  const isSafeForwardingTarget = async (
    callOrNew: TsCallExpression | import("typescript/ast").NewExpression,
    argIndex: number,
    validateParam: (
      param: import("typescript/ast").ParameterDeclaration,
      implFileName: string,
    ) => Promise<boolean>,
    validateSigType: (type: TsType | undefined) => Promise<boolean>,
  ): Promise<boolean> => {
    const sig = await checker.getResolvedSignature(callOrNew);
    if (
      !sig ||
      (await checker.isUnknownSignature(sig)) ||
      sig.hasRestParameter ||
      sig.thisParameter ||
      argIndex < 0 ||
      argIndex >= sig.parameters.length
    ) {
      return false;
    }

    const targetSym = await resolveStaticCalleeSymbol(callOrNew.expression);
    if (!targetSym) return false;

    const checkLeadingParams = (
      params: readonly import("typescript/ast").ParameterDeclaration[],
    ): boolean => {
      if (argIndex >= params.length) return false;
      for (let i = 0; i <= argIndex; i++) {
        const p = params[i]!;
        if (p.dotDotDotToken || (ast.isIdentifier(p.name) && p.name.text === "this")) {
          return false;
        }
      }
      return true;
    };

    if (ast.isCallExpression(callOrNew)) {
      const fnImpl = await resolveStaticInProgramFunction(targetSym);
      if (fnImpl) {
        if (!checkLeadingParams(fnImpl.parameters)) return false;
        if (!(await validateParam(fnImpl.parameters[argIndex]!, fnImpl.fileName))) {
          return false;
        }
      } else {
        const factoryReturned = await resolveInProgramFactoryReturnedCallables(targetSym);
        if (!factoryReturned) return false;
        for (const retFn of factoryReturned.callables) {
          if (!checkLeadingParams(retFn.parameters)) return false;
          if (!(await validateParam(retFn.parameters[argIndex]!, factoryReturned.fileName))) {
            return false;
          }
        }
      }
    } else {
      const ctorImpl = await resolveInProgramClassConstructor(targetSym);
      if (!ctorImpl) return false;
      if (!checkLeadingParams(ctorImpl.ctorDecl.parameters)) return false;
      if (!(await validateParam(ctorImpl.ctorDecl.parameters[argIndex]!, ctorImpl.classFileName))) {
        return false;
      }
    }

    const sigParamType = await checker.getParameterType(sig, argIndex);
    if (!(await validateSigType(sigParamType))) return false;
    const callParamType = await checker.getContextualTypeForArgumentAtIndex(callOrNew, argIndex);
    return validateSigType(callParamType);
  };

  const isSafeServiceCallForwarding = (
    callOrNew: TsCallExpression | import("typescript/ast").NewExpression,
    argIndex: number,
    serviceKind: ServiceKind,
  ): Promise<boolean> =>
    isSafeForwardingTarget(
      callOrNew,
      argIndex,
      async (param) => {
        if (!ast.isIdentifier(param.name)) return false;
        return matchesServiceKind(await checker.getTypeAtLocation(param), serviceKind);
      },
      (sigType) => matchesServiceKind(sigType, serviceKind),
    );

  const isBuiltInLibDeclPath = (path: string): boolean => {
    const normalized = path.replaceAll("\\", "/");
    return /(?:^|\/)lib\.[^/]+\.d\.ts$/i.test(normalized) || normalized.startsWith("bundled:///");
  };

  const isLibWeakMapKeyCall = async (
    callExpr: TsCallExpression,
    argIndex: number,
  ): Promise<boolean> => {
    if (argIndex !== 0) return false;
    let callee: TsNode = callExpr.expression;
    while (ast.isParenthesizedExpression(callee)) callee = callee.expression;
    if (!ast.isPropertyAccessExpression(callee)) return false;
    if (!WEAKMAP_KEY_METHODS.has(callee.name.text)) return false;
    const recvType = await unwrapNullableType(checker, await getTypeOfNode(callee.expression));
    if (!recvType || isObviouslyPrimitiveType(recvType)) return false;
    const { sym } = await getTypeSymbolAndAlias(recvType);
    if (!sym || sym.name !== "WeakMap" || sym.declarations.length === 0) return false;
    return sym.declarations.every((d) => isBuiltInLibDeclPath(d.path));
  };

  const isSafeOptionsBagParam = async (
    param: import("typescript/ast").ParameterDeclaration,
    implFileName: string,
    objPropMatchesKind: (rawObjType: TsType | undefined) => Promise<boolean>,
  ): Promise<boolean> => {
    if (
      param.dotDotDotToken ||
      !ast.isIdentifier(param.name) ||
      param.name.text === "this" ||
      (param.modifiers && param.modifiers.length > 0)
    ) {
      return false;
    }
    const paramType = await checker.getTypeAtLocation(param);
    if (!(await objPropMatchesKind(paramType))) return false;
    const paramSym = await checker.getSymbolAtLocation(param.name);
    if (!paramSym) return false;
    const handles = await checker.getReferencesToSymbolInFile(implFileName, paramSym);
    for (const handle of handles) {
      const refNode = await handle.resolve();
      if (!refNode) return false;
      if (refNode === param.name || isInTypePosition(refNode, ast)) continue;
      const outer = unwrapOuterParensAndSatisfies(refNode, ast);
      const outerParent = outer.parent;
      if (
        !outerParent ||
        !ast.isPropertyAccessExpression(outerParent) ||
        outerParent.expression !== outer ||
        isMutationTarget(outerParent)
      ) {
        return false;
      }
    }
    return true;
  };

  const isSafeOptionsBagForwarding = async (
    propAssign:
      | import("typescript/ast").ShorthandPropertyAssignment
      | import("typescript/ast").PropertyAssignment,
    serviceKind: ServiceKind,
  ): Promise<boolean> => {
    const propName = ast.isShorthandPropertyAssignment(propAssign)
      ? ast.isIdentifier(propAssign.name)
        ? propAssign.name.text
        : null
      : ast.isIdentifier(propAssign.name)
        ? propAssign.name.text
        : ast.isStringLiteral(propAssign.name) ||
            ast.isNoSubstitutionTemplateLiteral(propAssign.name)
          ? propAssign.name.text
          : null;
    if (propName === null) return false;

    const objLit = propAssign.parent;
    if (!objLit || !ast.isObjectLiteralExpression(objLit)) return false;
    for (const prop of objLit.properties) {
      if (ast.isShorthandPropertyAssignment(prop)) continue;
      if (!ast.isPropertyAssignment(prop)) return false;
      let init: TsExpression = prop.initializer;
      while (
        ast.isParenthesizedExpression(init) ||
        ast.isSatisfiesExpression(init) ||
        ast.isAsExpression(init) ||
        ast.isTypeAssertion(init) ||
        ast.isNonNullExpression(init)
      ) {
        init = init.expression;
      }
      if (ast.isFunctionExpression(init)) return false;
    }
    const objOuter = unwrapOuterParensAndSatisfies(objLit, ast);
    const callOrNew = objOuter.parent;
    if (!callOrNew || (!ast.isCallExpression(callOrNew) && !ast.isNewExpression(callOrNew))) {
      return false;
    }
    const argIndex = callOrNew.arguments?.indexOf(objOuter as TsExpression) ?? -1;
    if (argIndex < 0) return false;

    const objPropMatchesKind = async (rawObjType: TsType | undefined): Promise<boolean> => {
      const objType = await unwrapNullableType(checker, rawObjType);
      if (
        !objType ||
        isObviouslyPrimitiveType(objType) ||
        (objType.flags &
          (asyncApi.TypeFlags.Any |
            asyncApi.TypeFlags.Unknown |
            asyncApi.TypeFlags.Never |
            asyncApi.TypeFlags.TypeParameter)) !==
          0
      ) {
        return false;
      }
      const propSym = await checker.getPropertyOfType(objType, propName);
      if (!propSym) return false;
      const propType = await checker.getTypeOfSymbol(propSym);
      return matchesServiceKind(propType, serviceKind);
    };

    return isSafeForwardingTarget(
      callOrNew,
      argIndex,
      (param, implFileName) => isSafeOptionsBagParam(param, implFileName, objPropMatchesKind),
      objPropMatchesKind,
    );
  };

  const resolveEnclosingClassNode = (
    node: TsNode,
  ): import("typescript/ast").ClassDeclaration | null => {
    let cur: TsNode | undefined = node.parent;
    while (cur) {
      if (ast.isClassDeclaration(cur)) {
        return cur.name ? cur : null;
      }
      if (
        ast.isClassExpression(cur) ||
        ast.isFunctionDeclaration(cur) ||
        ast.isFunctionExpression(cur) ||
        ast.isObjectLiteralExpression(cur) ||
        ast.isSourceFile(cur) ||
        cur.kind === ast.SyntaxKind.ClassStaticBlockDeclaration
      ) {
        return null;
      }
      if (
        (ast.isMethodDeclaration(cur) ||
          ast.isGetAccessorDeclaration(cur) ||
          ast.isSetAccessorDeclaration(cur) ||
          ast.isPropertyDeclaration(cur)) &&
        cur.modifiers?.some((m) => m.kind === ast.SyntaxKind.StaticKeyword)
      ) {
        return null;
      }
      cur = cur.parent;
    }
    return null;
  };

  const isOwnInProgramClassProperty = async (propAccessNode: TsNode): Promise<boolean> => {
    const enclosingClass = resolveEnclosingClassNode(propAccessNode);
    if (
      !enclosingClass ||
      enclosingClass.modifiers?.some((m) => m.kind === ast.SyntaxKind.DeclareKeyword)
    ) {
      return false;
    }
    const classSf = sourceFileOfNode(enclosingClass);
    const classDisplay = classSf ? toDisplayPath(classSf.fileName) : null;
    if (!classDisplay || !state.programUserFiles.has(classDisplay)) return false;

    const propSym = await checker.getSymbolAtLocation(propAccessNode);
    if (!propSym || propSym.declarations.length !== 1) return false;
    const propDecl = await propSym.declarations[0]!.resolve();
    if (
      !propDecl ||
      !ast.isPropertyDeclaration(propDecl) ||
      propDecl.parent !== enclosingClass ||
      propDecl.modifiers?.some((m) => m.kind === ast.SyntaxKind.StaticKeyword)
    ) {
      return false;
    }
    return true;
  };

  const checkInstanceEscape = async (node: TsNode): Promise<void> => {
    const outer = unwrapOuterParensAndSatisfies(node, ast);
    const parent = outer.parent;
    if (!parent) return;
    if (
      (ast.isPropertyAccessExpression(parent) || ast.isElementAccessExpression(parent)) &&
      parent.expression === outer
    ) {
      return;
    }
    if (
      ast.isExpressionStatement(parent) ||
      (ast.isVoidExpression(parent) && parent.parent && ast.isExpressionStatement(parent.parent))
    ) {
      return;
    }
    const isNullishLit = (expr: TsNode): boolean =>
      expr.kind === ast.SyntaxKind.NullKeyword ||
      (ast.isIdentifier(expr) && expr.text === "undefined");
    if (
      ((ast.isIfStatement(parent) || ast.isWhileStatement(parent) || ast.isDoStatement(parent)) &&
        parent.expression === outer) ||
      (ast.isForStatement(parent) && parent.condition === outer) ||
      (ast.isConditionalExpression(parent) && parent.condition === outer) ||
      (ast.isPrefixUnaryExpression(parent) &&
        parent.operator === ast.SyntaxKind.ExclamationToken) ||
      (ast.isBinaryExpression(parent) &&
        ((parent.operatorToken.kind === ast.SyntaxKind.AmpersandAmpersandToken &&
          parent.left === outer) ||
          ((parent.operatorToken.kind === ast.SyntaxKind.EqualsEqualsToken ||
            parent.operatorToken.kind === ast.SyntaxKind.ExclamationEqualsToken ||
            parent.operatorToken.kind === ast.SyntaxKind.EqualsEqualsEqualsToken ||
            parent.operatorToken.kind === ast.SyntaxKind.ExclamationEqualsEqualsToken) &&
            ((parent.left === outer && isNullishLit(parent.right)) ||
              (parent.right === outer && isNullishLit(parent.left))))))
    ) {
      return;
    }
    let checkParent: TsNode = parent;
    let checkChild: TsNode = outer;
    while (
      ast.isAwaitExpression(checkParent) ||
      ast.isYieldExpression(checkParent) ||
      (ast.isConditionalExpression(checkParent) &&
        (checkParent.whenTrue === checkChild || checkParent.whenFalse === checkChild)) ||
      (ast.isBinaryExpression(checkParent) &&
        (checkParent.operatorToken.kind === ast.SyntaxKind.BarBarToken ||
          checkParent.operatorToken.kind === ast.SyntaxKind.QuestionQuestionToken))
    ) {
      checkChild = unwrapOuterParensAndSatisfies(checkParent, ast);
      if (!checkChild.parent) return;
      checkParent = checkChild.parent;
    }
    if (
      (ast.isPropertyAccessExpression(checkParent) || ast.isElementAccessExpression(checkParent)) &&
      checkParent.expression === checkChild
    ) {
      return;
    }
    const type = await getTypeOfNode(node);
    const hasValidType = Boolean(
      type && !isObviouslyPrimitiveType(type) && !asyncApi.isErrorType(type),
    );
    const initIsI18n = hasValidType && (await isI18nType(checker, type));
    const initIsText = hasValidType && !initIsI18n && (await isTextApiType(checker, type));
    const initIsTables =
      hasValidType && !initIsI18n && !initIsText && (await isTablesServiceType(checker, type));
    const initLoadedTable =
      hasValidType && !initIsI18n && !initIsText && !initIsTables
        ? await resolveLoadedTableName(checker, type, node)
        : null;

    let holderEntries: readonly ServiceScopeEntry[] | null = null;
    let holderSyms: ReadonlySet<TsSymbol> | null = null;
    if (!initIsI18n && !initIsText && !initIsTables && !initLoadedTable) {
      if (hasValidType) {
        const holderInfo = await resolveServiceHolderInfo(checker, type);
        if (holderInfo) {
          holderEntries = holderInfo.entries;
          holderSyms = new Set(holderInfo.syms);
        }
      }
      if (!holderEntries && node.kind === ast.SyntaxKind.ThisKeyword) {
        const enclosingClass = resolveEnclosingClassNode(node);
        if (
          enclosingClass &&
          enclosingClass.name &&
          !enclosingClass.modifiers?.some((m) => m.kind === ast.SyntaxKind.DeclareKeyword) &&
          state.serviceFieldClasses.size > 0
        ) {
          const classSym = await checker.getSymbolAtLocation(enclosingClass.name);
          const entries = classSym ? state.serviceFieldClasses.get(classSym) : undefined;
          if (classSym && entries) {
            holderEntries = entries;
            holderSyms = new Set([classSym]);
          }
        }
      }
      if (!holderEntries || !holderSyms) return;
    }

    const serviceKind: ServiceKind = initIsI18n
      ? "i18n"
      : initIsText
        ? "text"
        : initIsTables
          ? "tables"
          : initLoadedTable
            ? { loadedTable: initLoadedTable }
            : { holderSyms: holderSyms!, holderEntries: holderEntries! };

    if (
      ast.isVariableDeclaration(checkParent) &&
      checkParent.initializer === checkChild &&
      isConstBindingDecl(checkParent)
    ) {
      if (!holderEntries && ast.isObjectBindingPattern(checkParent.name)) return;
      if (ast.isIdentifier(checkParent.name)) {
        const varType = await checker.getTypeAtLocation(checkParent.name);
        if (await matchesServiceKind(varType, serviceKind)) return;
      }
    }

    if (
      ast.isBinaryExpression(checkParent) &&
      checkParent.operatorToken.kind === ast.SyntaxKind.EqualsToken &&
      checkParent.right === checkChild &&
      ast.isPropertyAccessExpression(checkParent.left) &&
      checkParent.left.expression.kind === ast.SyntaxKind.ThisKeyword
    ) {
      const lhsType = await getTypeOfNode(checkParent.left);
      if (
        (await isOwnInProgramClassProperty(checkParent.left)) &&
        (await matchesServiceKind(lhsType, serviceKind))
      ) {
        return;
      }
    }

    if (ast.isCallExpression(checkParent) || ast.isNewExpression(checkParent)) {
      const argIndex = checkParent.arguments?.indexOf(checkChild as TsExpression) ?? -1;
      if (argIndex >= 0) {
        if (
          ast.isCallExpression(checkParent) &&
          (await isLibWeakMapKeyCall(checkParent, argIndex))
        ) {
          return;
        }
        if (await isSafeServiceCallForwarding(checkParent, argIndex, serviceKind)) {
          return;
        }
      }
    }

    if (
      (ast.isShorthandPropertyAssignment(checkParent) && checkParent.name === checkChild) ||
      (ast.isPropertyAssignment(checkParent) && checkParent.initializer === checkChild)
    ) {
      if (await isSafeOptionsBagForwarding(checkParent, serviceKind)) return;
    }

    if (initIsI18n || initIsText) {
      addUnknown(
        "messages",
        "method-escape",
        "i18n/TextApi instance escapes local direct usage",
        node,
      );
    } else if (initIsTables) {
      addUnknown(
        "table-rows",
        "method-escape",
        "Tables service instance escapes local direct usage",
        node,
      );
    } else if (initLoadedTable) {
      addUnknown(
        "table-rows",
        "table-escape",
        `LoadedTable "${initLoadedTable}" instance escapes local direct usage`,
        node,
        initLoadedTable,
      );
    } else if (holderEntries) {
      for (const entry of holderEntries) {
        if (entry.scope === "messages") {
          addUnknown(
            "messages",
            "method-escape",
            "Class instance holding i18n/TextApi service escapes direct usage",
            node,
          );
        } else if (entry.table !== undefined) {
          addUnknown(
            "table-rows",
            "table-escape",
            `Class instance holding LoadedTable "${entry.table}" escapes direct usage`,
            node,
            entry.table,
          );
        } else {
          addUnknown(
            "table-rows",
            "method-escape",
            "Class instance holding Tables service escapes direct usage",
            node,
          );
        }
      }
    }
  };

  return { checkInstanceEscape };
}
