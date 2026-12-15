import { parseSync } from "@babel/core";

export interface TsxStylePatchTarget {
  readonly file?: string;
  readonly line: number;
  readonly column: number;
  readonly overrides: Record<string, unknown>;
}

export type TsxStylePatchResult =
  | { readonly applied: true; readonly code: string; readonly message: string }
  | { readonly applied: false; readonly message: string };

interface AstLocation {
  readonly start: { readonly line: number; readonly column: number };
  readonly end: { readonly line: number; readonly column: number };
}

interface AstNode {
  readonly type: string;
  readonly start?: number | null;
  readonly end?: number | null;
  readonly loc?: AstLocation | null;
  readonly [key: string]: unknown;
}

interface JsxOpeningElementNode extends AstNode {
  readonly type: "JSXOpeningElement";
  readonly name: AstNode;
  readonly attributes: readonly AstNode[];
  readonly selfClosing: boolean;
  readonly typeArguments?: AstNode | null;
  readonly typeParameters?: AstNode | null;
}

interface JsxAttributeNode extends AstNode {
  readonly type: "JSXAttribute";
  readonly name: AstNode;
  readonly value: AstNode | null;
}

interface ObjectExpressionNode extends AstNode {
  readonly type: "ObjectExpression";
  readonly properties: readonly AstNode[];
}

interface ObjectPropertyNode extends AstNode {
  readonly type: "ObjectProperty";
  readonly key: AstNode;
  readonly value: AstNode;
  readonly computed: boolean;
  readonly shorthand: boolean;
  readonly kind: string;
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const VALID_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function isAstNode(value: unknown): value is AstNode {
  return value !== null && typeof value === "object" && typeof (value as AstNode).type === "string";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseTsxAst(source: string, file: string): AstNode | null {
  try {
    const parsed = parseSync(source, {
      filename: file,
      parserOpts: { plugins: ["typescript", "jsx"] },
      ast: true,
      code: false,
      configFile: false,
      babelrc: false,
    });
    return isAstNode(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function visitAst(node: AstNode, visitor: (child: AstNode) => void): void {
  visitor(node);
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "start" || key === "end" || key === "type" || key === "extra") {
      continue;
    }
    const field = node[key];
    if (Array.isArray(field)) {
      for (const item of field) {
        if (isAstNode(item)) visitAst(item, visitor);
      }
    } else if (isAstNode(field)) {
      visitAst(field, visitor);
    }
  }
}

function findJsxOpeningElement(
  root: AstNode,
  line: number,
  column: number,
): JsxOpeningElementNode | null {
  const candidates: JsxOpeningElementNode[] = [];
  visitAst(root, (node) => {
    if (node.type === "JSXOpeningElement" && node.loc?.start.line === line) {
      candidates.push(node as JsxOpeningElementNode);
    }
  });
  const oneBasedMatch = candidates.find((node) => (node.loc?.start.column ?? -1) + 1 === column);
  if (oneBasedMatch) return oneBasedMatch;
  const zeroBasedMatch = candidates.find((node) => node.loc?.start.column === column);
  return zeroBasedMatch ?? null;
}

function formatPropertyKey(key: string): string {
  return VALID_IDENTIFIER_RE.test(key) ? key : JSON.stringify(key);
}

function formatJsValue(value: unknown, indent: string): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Non-finite numeric style value (${String(value)}) is unsupported.`);
    }
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value === null) return "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatJsValue(item, indent)).join(", ")}]`;
  }
  if (isPlainObject(value)) {
    const entries: string[] = [];
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      entries.push(`${formatPropertyKey(k)}: ${formatJsValue(v, `${indent}  `)}`);
    }
    return entries.length === 0 ? "{}" : `{ ${entries.join(", ")} }`;
  }
  throw new Error(`Unsupported style value of type ${typeof value}.`);
}

function validateOverrides(overrides: Record<string, unknown>, path = "style"): void {
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    const fieldPath = `${path}.${key}`;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new Error(`Unsupported non-finite value at ${fieldPath}.`);
      }
      continue;
    }
    if (typeof value === "string" || typeof value === "boolean" || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined) throw new Error(`Array item at ${fieldPath} cannot be undefined.`);
      }
      formatJsValue(value, "");
      continue;
    }
    if (isPlainObject(value)) {
      validateOverrides(value, fieldPath);
      continue;
    }
    throw new Error(`Unsupported value type (${typeof value}) at ${fieldPath}.`);
  }
}

function hasAnyDefinedValue(record: Record<string, unknown>): boolean {
  for (const value of Object.values(record)) {
    if (value === undefined) continue;
    if (isPlainObject(value)) {
      if (hasAnyDefinedValue(value)) return true;
      continue;
    }
    return true;
  }
  return false;
}

function staticPropertyName(prop: ObjectPropertyNode): string | null {
  if (prop.computed) return null;
  if (prop.key.type === "Identifier" && typeof prop.key.name === "string") {
    return prop.key.name;
  }
  if (prop.key.type === "StringLiteral" && typeof prop.key.value === "string") {
    return prop.key.value;
  }
  return null;
}

function lineIndentAtOffset(source: string, offset: number): string {
  const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
  let end = lineStart;
  while (end < source.length && (source[end] === " " || source[end] === "\t")) {
    end++;
  }
  return source.slice(lineStart, end);
}

function findNextCommaBefore(source: string, start: number, limit: number): number | null {
  let i = start;
  while (i < limit) {
    const ch = source[i];
    if (ch === ",") return i;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? limit : nl + 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const endComment = source.indexOf("*/", i + 2);
      i = endComment === -1 ? limit : endComment + 2;
      continue;
    }
    break;
  }
  return null;
}

function findPrevCommaAfter(source: string, start: number, propStart: number): number | null {
  let i = propStart - 1;
  while (i >= start) {
    const ch = source[i];
    if (ch === ",") return i;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i--;
      continue;
    }
    break;
  }
  return null;
}

function buildRunRemovalEdit(
  source: string,
  objStart: number,
  objEnd: number,
  runStartIndex: number,
  firstStart: number,
  lastEnd: number,
  removedCommaOffsets: Set<number>,
): TextEdit {
  const trailingComma = findNextCommaBefore(source, lastEnd, objEnd - 1);
  if (trailingComma !== null) {
    removedCommaOffsets.add(trailingComma);
    let deleteStart = firstStart;
    let deleteEnd = trailingComma + 1;

    // In multiline lists, remove full lines when nothing else shares the start/end lines.
    const lineStart = source.lastIndexOf("\n", firstStart - 1) + 1;
    const onlySpacesBefore = /^[ \t]*$/.test(source.slice(lineStart, firstStart));
    const afterComma = source.slice(trailingComma + 1, objEnd - 1);
    const sameLineTailMatch = /^[ \t]*\r?\n/.exec(afterComma);
    if (onlySpacesBefore && sameLineTailMatch !== null) {
      deleteStart = lineStart;
      deleteEnd = trailingComma + 1 + sameLineTailMatch[0].length;
    } else if (source[deleteEnd] === " ") {
      deleteEnd += 1;
    }
    return { start: deleteStart, end: deleteEnd, text: "" };
  }

  if (runStartIndex > 0) {
    const prevComma = findPrevCommaAfter(source, objStart + 1, firstStart);
    if (prevComma !== null) {
      removedCommaOffsets.add(prevComma);
      return { start: prevComma, end: lastEnd, text: "" };
    }
  }

  return { start: firstStart, end: lastEnd, text: "" };
}

function collectObjectEdits(
  source: string,
  obj: ObjectExpressionNode,
  patch: Record<string, unknown>,
  edits: TextEdit[],
  locLabel: string,
): string | null {
  if (typeof obj.start !== "number" || typeof obj.end !== "number") {
    return `Missing AST offsets for style object at ${locLabel}.`;
  }

  const multiline =
    obj.loc !== null && obj.loc !== undefined && obj.loc.start.line !== obj.loc.end.line;
  const firstMember = obj.properties[0];
  const baseIndent = lineIndentAtOffset(source, obj.start);
  const memberIndent =
    firstMember && typeof firstMember.start === "number" && multiline
      ? lineIndentAtOffset(source, firstMember.start)
      : `${baseIndent}  `;

  const existingByKey = new Map<
    string,
    { readonly index: number; readonly node: ObjectPropertyNode }
  >();
  obj.properties.forEach((member, index) => {
    if (member.type !== "ObjectProperty") return;
    const prop = member as ObjectPropertyNode;
    const key = staticPropertyName(prop);
    if (key !== null) {
      existingByKey.set(key, { index, node: prop });
    }
  });

  const inserts: string[] = [];
  const removedIndices = new Set<number>();
  const removedCommaOffsets = new Set<number>();

  for (const [key, rawValue] of Object.entries(patch)) {
    const existing = existingByKey.get(key);
    if (existing !== undefined) {
      const prop = existing.node;
      if (typeof prop.start !== "number" || typeof prop.end !== "number") {
        return `Missing AST offsets for style property '${key}' at ${locLabel}.`;
      }
      if (rawValue === undefined) {
        removedIndices.add(existing.index);
        continue;
      }
      if (isPlainObject(rawValue) && prop.value.type === "ObjectExpression") {
        const nestedErr = collectObjectEdits(
          source,
          prop.value as ObjectExpressionNode,
          rawValue,
          edits,
          locLabel,
        );
        if (nestedErr !== null) return nestedErr;
        continue;
      }
      const valueCode = formatJsValue(rawValue, memberIndent);
      if (prop.shorthand) {
        edits.push({
          start: prop.start,
          end: prop.end,
          text: `${formatPropertyKey(key)}: ${valueCode}`,
        });
      } else if (typeof prop.value.start === "number" && typeof prop.value.end === "number") {
        edits.push({ start: prop.value.start, end: prop.value.end, text: valueCode });
      }
      continue;
    }

    if (rawValue === undefined) continue;
    if (isPlainObject(rawValue) && !hasAnyDefinedValue(rawValue)) continue;
    inserts.push(`${formatPropertyKey(key)}: ${formatJsValue(rawValue, memberIndent)}`);
  }

  // Merge contiguous removed properties into disjoint span edits before planning inserts.
  let idx = 0;
  while (idx < obj.properties.length) {
    if (!removedIndices.has(idx)) {
      idx += 1;
      continue;
    }
    const runStart = idx;
    while (idx + 1 < obj.properties.length && removedIndices.has(idx + 1)) {
      idx += 1;
    }
    const runEnd = idx;
    const first = obj.properties[runStart]!;
    const last = obj.properties[runEnd]!;
    edits.push(
      buildRunRemovalEdit(
        source,
        obj.start,
        obj.end,
        runStart,
        first.start!,
        last.end!,
        removedCommaOffsets,
      ),
    );
    idx += 1;
  }

  if (inserts.length === 0) return null;

  let lastSurviving: AstNode | undefined;
  for (let i = obj.properties.length - 1; i >= 0; i--) {
    if (!removedIndices.has(i)) {
      lastSurviving = obj.properties[i];
      break;
    }
  }

  if (lastSurviving && typeof lastSurviving.end === "number") {
    const foundComma = findNextCommaBefore(source, lastSurviving.end, obj.end - 1);
    const commaAvailable = foundComma !== null && !removedCommaOffsets.has(foundComma);
    const insertAt = commaAvailable ? foundComma + 1 : lastSurviving.end;
    if (multiline) {
      const commaPrefix = commaAvailable ? "" : ",";
      const tailTrailingComma = commaAvailable ? "," : "";
      const block = inserts
        .map((entry) => `\n${memberIndent}${entry}${tailTrailingComma}`)
        .join("");
      edits.push({ start: insertAt, end: insertAt, text: `${commaPrefix}${block}` });
    } else {
      const prefix = commaAvailable ? " " : ", ";
      edits.push({ start: insertAt, end: insertAt, text: `${prefix}${inserts.join(", ")}` });
    }
    return null;
  }

  if (obj.properties.length === 0) {
    if (multiline) {
      const block = inserts.map((entry) => `\n${memberIndent}${entry},`).join("");
      edits.push({
        start: obj.start + 1,
        end: obj.end - 1,
        text: `${block}\n${baseIndent}`,
      });
    } else {
      edits.push({
        start: obj.start + 1,
        end: obj.end - 1,
        text: ` ${inserts.join(", ")} `,
      });
    }
    return null;
  }

  // All existing properties are being removed while new properties are added.
  const insertAt = obj.end - 1;
  if (multiline) {
    const block = inserts.map((entry) => `${memberIndent}${entry},\n`).join("");
    edits.push({ start: insertAt, end: insertAt, text: `${block}${baseIndent}` });
  } else {
    edits.push({ start: insertAt, end: insertAt, text: ` ${inserts.join(", ")} ` });
  }
  return null;
}

function applyTextEdits(source: string, edits: readonly TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let next = source;
  let lastStart = source.length + 1;
  for (const edit of sorted) {
    if (edit.end > lastStart) {
      throw new Error(`Overlapping AST patch edits around offset ${edit.start}..${edit.end}.`);
    }
    next = `${next.slice(0, edit.start)}${edit.text}${next.slice(edit.end)}`;
    lastStart = edit.start;
  }
  return next;
}

/**
 * Patches or inserts a static `style={{ ... }}` attribute on the JSX element located at
 * `target.line:target.column` using `@babel/core`'s TSX AST parser.
 */
export function patchTsxStyleAtLocation(
  source: string,
  target: TsxStylePatchTarget,
): TsxStylePatchResult {
  const fileLabel = target.file ?? "<tsx>";
  const locLabel = `${fileLabel}:${target.line}:${target.column}`;

  if (
    !Number.isInteger(target.line) ||
    target.line < 1 ||
    !Number.isInteger(target.column) ||
    target.column < 0
  ) {
    return {
      applied: false,
      message: `Invalid JSX source coordinates at ${locLabel}.`,
    };
  }
  if (!isPlainObject(target.overrides)) {
    return {
      applied: false,
      message: `Style overrides must be a plain object for ${locLabel}.`,
    };
  }

  try {
    validateOverrides(target.overrides);
  } catch (error) {
    return {
      applied: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const ast = parseTsxAst(source, fileLabel);
  if (ast === null) {
    return {
      applied: false,
      message: `Failed to parse TSX source for ${locLabel}.`,
    };
  }

  const opening = findJsxOpeningElement(ast, target.line, target.column);
  if (opening === null) {
    return {
      applied: false,
      message: `No JSX element found at ${locLabel}.`,
    };
  }

  let styleAttr: JsxAttributeNode | null = null;
  for (const attr of opening.attributes) {
    if (
      attr.type === "JSXAttribute" &&
      isAstNode(attr.name) &&
      attr.name.type === "JSXIdentifier" &&
      attr.name.name === "style"
    ) {
      styleAttr = attr as JsxAttributeNode;
    }
  }

  const edits: TextEdit[] = [];
  if (styleAttr === null) {
    if (!hasAnyDefinedValue(target.overrides)) {
      return {
        applied: false,
        message: `No non-empty style overrides to insert at ${locLabel}.`,
      };
    }
    const entries: string[] = [];
    for (const [key, value] of Object.entries(target.overrides)) {
      if (value === undefined) continue;
      if (isPlainObject(value) && !hasAnyDefinedValue(value)) continue;
      entries.push(`${formatPropertyKey(key)}: ${formatJsValue(value, "")}`);
    }
    const lastAttr = opening.attributes.at(-1);
    const anchor =
      lastAttr?.end ??
      opening.typeArguments?.end ??
      opening.typeParameters?.end ??
      opening.name.end;
    if (typeof anchor !== "number") {
      return {
        applied: false,
        message: `Missing AST offsets on JSX element at ${locLabel}.`,
      };
    }
    const attrText = `style={{ ${entries.join(", ")} }}`;
    const isMultilineTag =
      opening.loc !== null &&
      opening.loc !== undefined &&
      opening.loc.start.line !== opening.loc.end.line &&
      lastAttr !== undefined &&
      typeof lastAttr.start === "number";
    if (isMultilineTag) {
      const propIndent = lineIndentAtOffset(source, lastAttr.start!);
      edits.push({ start: anchor, end: anchor, text: `\n${propIndent}${attrText}` });
    } else {
      edits.push({ start: anchor, end: anchor, text: ` ${attrText}` });
    }
  } else {
    const val = styleAttr.value;
    if (
      val === null ||
      val.type !== "JSXExpressionContainer" ||
      !isAstNode(val.expression) ||
      val.expression.type !== "ObjectExpression"
    ) {
      return {
        applied: false,
        message: `Cannot write back to non-object style expression at ${locLabel}.`,
      };
    }
    const err = collectObjectEdits(
      source,
      val.expression as ObjectExpressionNode,
      target.overrides,
      edits,
      locLabel,
    );
    if (err !== null) {
      return { applied: false, message: err };
    }
    if (edits.length === 0) {
      return {
        applied: true,
        code: source,
        message: `No style changes needed at ${locLabel}.`,
      };
    }
  }

  let patchedCode: string;
  try {
    patchedCode = applyTextEdits(source, edits);
  } catch (error) {
    return {
      applied: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (parseTsxAst(patchedCode, fileLabel) === null) {
    return {
      applied: false,
      message: `Refused writeback because patched TSX failed syntax verification at ${locLabel}.`,
    };
  }

  return {
    applied: true,
    code: patchedCode,
    message: `Updated style properties in ${locLabel}.`,
  };
}
