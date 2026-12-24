import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse, type ParserPlugin } from "@babel/parser";
import _traverse, { type Binding, type Node, type NodePath } from "@babel/traverse";
import type { Problem, Project } from "@takten/tools-host";

import { compileVectorPath, compileIconPath } from "./vectorPathCompile";
import { transformUiHotMountSource, type UiHotMountTransformMode } from "./uiHotMountTransform";

type ProgramNode = Extract<Node, { type: "Program" }>;
type JSXAttributeNode = Extract<Node, { type: "JSXAttribute" }>;
type JSXElementNode = Extract<Node, { type: "JSXElement" }>;
type JSXFragmentNode = Extract<Node, { type: "JSXFragment" }>;
type JSXOpeningElementNode = Extract<Node, { type: "JSXOpeningElement" }>;
type ObjectExpressionNode = Extract<Node, { type: "ObjectExpression" }>;

const traverse: typeof _traverse =
  typeof _traverse === "function"
    ? _traverse
    : (_traverse as unknown as { readonly default: typeof _traverse }).default;

export interface TsxAutoReactiveOptions {
  /**
   * When true (set by `@takten/build` when bundling projects configured with `jsxImportSource: "@takten/ui"`),
   * transforms `.tsx`/`.jsx` files without requiring a direct `@takten/ui` import in the file, while still
   * skipping files that import React/other JSX frameworks or override `@jsxImportSource`.
   */
  readonly assumeTaktenJsxRuntime?: boolean;
}

export interface TsxAutoReactiveResult {
  readonly code: string;
  readonly changed: boolean;
}

interface WrapSpan {
  readonly start: number;
  readonly end: number;
}

interface InsertionEdit {
  readonly end?: number;
  readonly offset: number;
  readonly text: string;
  readonly order: 0 | 1 | 2;
}

interface ComponentSpec {
  readonly kind: "primitive" | "ui-kit";
  readonly reactiveProps: ReadonlySet<string>;
  readonly reactiveChildren: boolean;
}

const TSX_FILE_RE = /\.[jt]sx$/i;
const SOURCE_FILE_RE = /\.[cm]?[jt]sx?$/i;
const EVENT_HANDLER_PROP_RE = /^on[A-Z]/;
const RENDER_CALLBACK_PROP_RE = /^render[A-Z]/;
const GETTER_PREFIX = "__takten_get_";

const NON_REACTIVE_CALLBACK_OR_STRUCTURAL_PROPS = new Set([
  "key",
  "ref",
  "id",
  "focusId",
  "slot",
  "canPress",
  "draw",
  "by",
  "format",
  "resolveKey",
  "resolveIcon",
  "accepts",
  "preview",
  "childrenOf",
]);

const STYLE_OBJECT_PROPS = new Set([
  "style",
  "hoverStyle",
  "focusStyle",
  "pressStyle",
  "disabledStyle",
]);

const STYLE_PROP_KEYS = [
  "display",
  "position",
  "inset",
  "top",
  "right",
  "bottom",
  "left",
  "width",
  "height",
  "minWidth",
  "minHeight",
  "maxWidth",
  "maxHeight",
  "leastSize",
  "aspectRatio",
  "margin",
  "marginX",
  "marginY",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
  "padding",
  "paddingX",
  "paddingY",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderWidth",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "overflow",
  "direction",
  "wrap",
  "grow",
  "shrink",
  "basis",
  "justify",
  "align",
  "alignSelf",
  "alignContent",
  "justifyItems",
  "justifySelf",
  "gap",
  "rowGap",
  "columnGap",
  "columns",
  "rows",
  "autoColumns",
  "autoRows",
  "autoFlow",
  "gridColumn",
  "gridRow",
  "background",
  "borderColor",
  "radius",
  "radiusTopLeft",
  "radiusTopRight",
  "radiusBottomRight",
  "radiusBottomLeft",
  "shadow",
  "backdropBlur",
  "backdropFallback",
  "opacityMode",
  "material",
  "outlineColor",
  "outlineWidth",
  "outlineOffset",
  "opacity",
  "wash",
  "x",
  "y",
  "scale",
  "scaleX",
  "scaleY",
  "rotate",
  "reveal",
  "revealFrom",
  "zIndex",
  "color",
  "font",
  "fontSize",
  "fontWeight",
  "italic",
  "tabularNumbers",
  "lineHeight",
  "letterSpacing",
  "textAlign",
  "textOutline",
  "textShadow",
  "transition",
] as const;

const BOX_REACTIVE_PROPS = new Set([
  ...STYLE_PROP_KEYS,
  ...STYLE_OBJECT_PROPS,
  "disabled",
  "focusable",
  "hit",
  "hitSlop",
  "label",
]);

function withoutProps(base: ReadonlySet<string>, ...omit: readonly string[]): Set<string> {
  const next = new Set(base);
  for (const key of omit) next.delete(key);
  return next;
}

function withProps(base: ReadonlySet<string>, ...extra: readonly string[]): Set<string> {
  const next = new Set(base);
  for (const key of extra) next.add(key);
  return next;
}

const EMPTY_PROPS = new Set<string>();
const DISPLAY_BOX_SPEC: ComponentSpec = {
  kind: "primitive",
  reactiveProps: BOX_REACTIVE_PROPS,
  reactiveChildren: true,
};
const LEAF_BOX_SPEC: ComponentSpec = {
  kind: "primitive",
  reactiveProps: BOX_REACTIVE_PROPS,
  reactiveChildren: false,
};

const TAKTEN_PRIMITIVES = new Map<string, ComponentSpec>([
  ["Box", DISPLAY_BOX_SPEC],
  ["Row", DISPLAY_BOX_SPEC],
  ["Column", DISPLAY_BOX_SPEC],
  ["Grid", DISPLAY_BOX_SPEC],
  ["Stack", DISPLAY_BOX_SPEC],
  ["Scroll", DISPLAY_BOX_SPEC],
  [
    "Follow",
    {
      kind: "primitive",
      reactiveProps: withProps(BOX_REACTIVE_PROPS, "at", "visible"),
      reactiveChildren: true,
    },
  ],
  [
    "Draggable",
    {
      kind: "primitive",
      reactiveProps: withoutProps(BOX_REACTIVE_PROPS, "opacity"),
      reactiveChildren: true,
    },
  ],
  [
    "DropTarget",
    {
      kind: "primitive",
      reactiveProps: withoutProps(BOX_REACTIVE_PROPS, "focusable"),
      reactiveChildren: true,
    },
  ],
  [
    "Text",
    {
      kind: "primitive",
      reactiveProps: withProps(BOX_REACTIVE_PROPS, "textWrap", "maxLines", "visibleCharacters"),
      reactiveChildren: true,
    },
  ],
  [
    "Image",
    {
      kind: "primitive",
      reactiveProps: withProps(BOX_REACTIVE_PROPS, "src", "fit", "flipX", "flipY"),
      reactiveChildren: false,
    },
  ],
  [
    "NineSlice",
    {
      kind: "primitive",
      reactiveProps: withProps(BOX_REACTIVE_PROPS, "src"),
      reactiveChildren: false,
    },
  ],
  [
    "Icon",
    {
      kind: "primitive",
      reactiveProps: withProps(BOX_REACTIVE_PROPS, "name"),
      reactiveChildren: false,
    },
  ],
  ["Drawing", LEAF_BOX_SPEC],
  [
    "Vector",
    {
      kind: "primitive",
      reactiveProps: withProps(BOX_REACTIVE_PROPS, "shape", "strokeWidth", "dashOffset"),
      reactiveChildren: false,
    },
  ],
  ["FocusScope", LEAF_BOX_SPEC],
  ["FloatingNumberLayer", LEAF_BOX_SPEC],
  [
    "Offscreen",
    {
      kind: "primitive",
      reactiveProps: withProps(BOX_REACTIVE_PROPS, "at", "visible"),
      reactiveChildren: false,
    },
  ],
  [
    "VirtualList",
    {
      kind: "primitive",
      reactiveProps: withProps(BOX_REACTIVE_PROPS, "each", "lanes"),
      reactiveChildren: false,
    },
  ],
  [
    "ViewportHud",
    {
      kind: "primitive",
      reactiveProps: withProps(BOX_REACTIVE_PROPS, "viewport", "safeArea", "occluded"),
      reactiveChildren: false,
    },
  ],
  [
    "Show",
    { kind: "primitive", reactiveProps: new Set(["when", "fallback"]), reactiveChildren: false },
  ],
  [
    "Switch",
    { kind: "primitive", reactiveProps: new Set(["value", "fallback"]), reactiveChildren: false },
  ],
  ["For", { kind: "primitive", reactiveProps: new Set(["each"]), reactiveChildren: false }],
  ["Index", { kind: "primitive", reactiveProps: new Set(["each"]), reactiveChildren: false }],
  [
    "ThemeProvider",
    { kind: "primitive", reactiveProps: new Set(["theme"]), reactiveChildren: false },
  ],
  ["Provide", { kind: "primitive", reactiveProps: EMPTY_PROPS, reactiveChildren: false }],
  ["DragArea", { kind: "primitive", reactiveProps: EMPTY_PROPS, reactiveChildren: false }],
  ["Spacer", { kind: "primitive", reactiveProps: EMPTY_PROPS, reactiveChildren: false }],
]);

const uiKitSpec = (
  reactiveProps: ReadonlySet<string>,
  reactiveChildren = false,
): ComponentSpec => ({
  kind: "ui-kit",
  reactiveProps,
  reactiveChildren,
});

const TAKTEN_UI_KIT_COMPONENTS = new Map<string, ComponentSpec>([
  ["Arrow", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "side", "offset", "hidden"))],
  ["Badge", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "tone", "count", "dot"), true)],
  ["Button", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "variant"), true)],
  ["CardFan", uiKitSpec(withProps(withoutProps(BOX_REACTIVE_PROPS, "children"), "cards"))],
  ["Cooldown", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "left"))],
  [
    "CountUp",
    uiKitSpec(withProps(BOX_REACTIVE_PROPS, "textWrap", "maxLines", "visibleCharacters", "value")),
  ],
  ["Dialogue", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "line"))],
  [
    "ItemGrid",
    uiKitSpec(withProps(withoutProps(BOX_REACTIVE_PROPS, "columns"), "slots", "selected")),
  ],
  ["Joystick", uiKitSpec(EMPTY_PROPS)],
  [
    "KeyHint",
    uiKitSpec(withProps(withoutProps(BOX_REACTIVE_PROPS, "label"), "label", "device"), true),
  ],
  ["KeyHintBar", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "items", "device"))],
  ["ListBox", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "items", "lanes"))],
  ["Menu", uiKitSpec(new Set(["open", "items", "initialId"]))],
  ["Modal", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "open"))],
  ["NumberInput", uiKitSpec(BOX_REACTIVE_PROPS)],
  ["PageDots", uiKitSpec(BOX_REACTIVE_PROPS)],
  ["Popover", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "open", "minRoom"))],
  ["Positioner", uiKitSpec(new Set(["minRoom", "arrangements"]))],
  [
    "PrefabPortrait",
    uiKitSpec(
      withProps(
        withoutProps(BOX_REACTIVE_PROPS, "children", "background", "color"),
        "prefab",
        "partId",
        "overrides",
        "fit",
        "background",
        "backgroundAlpha",
        "outline",
        "flipX",
        "flipY",
        "imageFit",
        "imageColor",
      ),
    ),
  ],
  ["ProgressBar", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "value", "tone", "fill"))],
  ["RadialMenu", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "open", "items", "centerLabel"))],
  ["Radio", uiKitSpec(BOX_REACTIVE_PROPS, true)],
  ["RadioGroup", uiKitSpec(BOX_REACTIVE_PROPS)],
  ["RichTooltip", uiKitSpec(new Set(["compareExpanded", "open"]), true)],
  ["SegmentedControl", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "options"))],
  ["Select", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "options", "placeholder"))],
  ["Slider", uiKitSpec(BOX_REACTIVE_PROPS)],
  ["Split", uiKitSpec(BOX_REACTIVE_PROPS)],
  ["Tabs", uiKitSpec(BOX_REACTIVE_PROPS)],
  ["TextInput", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "placeholder"))],
  ["Toggle", uiKitSpec(BOX_REACTIVE_PROPS, true)],
  ["Checkbox", uiKitSpec(BOX_REACTIVE_PROPS, true)],
  ["Tooltip", uiKitSpec(EMPTY_PROPS, true)],
  ["TouchControls", uiKitSpec(EMPTY_PROPS)],
  ["TouchEditor", uiKitSpec(EMPTY_PROPS)],
  ["Tree", uiKitSpec(withProps(BOX_REACTIVE_PROPS, "roots"))],
]);

const OTHER_JSX_FRAMEWORKS = ["react", "react-dom", "preact", "solid-js", "vue"] as const;

const AST_METADATA_KEYS = new Set([
  "type",
  "start",
  "end",
  "loc",
  "extra",
  "leadingComments",
  "trailingComments",
  "innerComments",
]);

function isTaktenUiEntry(source: string): boolean {
  return source === "@takten/ui" || source.startsWith("@takten/ui/");
}

function isTaktenUiKitEntry(source: string): boolean {
  return source === "@takten/ui-kit" || source.startsWith("@takten/ui-kit/");
}

function isTaktenUiSource(source: string): boolean {
  return isTaktenUiEntry(source) || isTaktenUiKitEntry(source);
}

function isOtherJsxFramework(source: string): boolean {
  return OTHER_JSX_FRAMEWORKS.some((pkg) => source === pkg || source.startsWith(`${pkg}/`));
}

function parserPluginsFor(filename: string): ParserPlugin[] {
  return filename.toLowerCase().endsWith(".tsx") ? ["typescript", "jsx"] : ["jsx"];
}

function isEligibleTaktenJsxFile(
  ast: ReturnType<typeof parse>,
  assumeTaktenJsxRuntime: boolean,
): boolean {
  let hasTaktenPragma = false;
  let hasOtherJsxPragma = false;

  if (ast.comments) {
    for (const comment of ast.comments) {
      const importSourceMatch = /@jsxImportSource\s+(\S+)/.exec(comment.value);
      if (importSourceMatch) {
        if (importSourceMatch[1] === "@takten/ui") hasTaktenPragma = true;
        else hasOtherJsxPragma = true;
      }
      if (/@jsx\s+\S+/.test(comment.value)) {
        hasOtherJsxPragma = true;
      }
    }
  }
  if (hasOtherJsxPragma) return false;

  let hasTaktenImport = false;
  let hasOtherFramework = false;
  const program = ast.program as ProgramNode;
  for (const stmt of program.body) {
    if (stmt.type !== "ImportDeclaration") continue;
    const source = stmt.source.value;
    if (isTaktenUiSource(source)) hasTaktenImport = true;
    else if (isOtherJsxFramework(source)) hasOtherFramework = true;
  }

  if (hasOtherFramework) return false;
  if (hasTaktenImport || hasTaktenPragma) return true;
  if (!assumeTaktenJsxRuntime) return false;

  // When relying on project-level `jsxImportSource: "@takten/ui"`, skip files containing intrinsic
  // lowercase HTML/SVG tags since `@takten/ui` defines `IntrinsicElements = Record<never, never>`.
  let hasLowercaseIntrinsicTag = false;
  traverse(ast, {
    JSXOpeningElement(path) {
      const name = path.node.name;
      if (name.type === "JSXIdentifier" && /^[a-z]/.test(name.name)) {
        hasLowercaseIntrinsicTag = true;
        path.stop();
      }
    },
  });
  return !hasLowercaseIntrinsicTag;
}

/**
 * Walks an expression subtree (stopping at nested function/class-method boundaries) and returns
 * true if any unnested `await` or `yield` expression is present. Wrapping such an expression into
 * a synchronous `() => (...)` thunk would emit a `SyntaxError`.
 */
function containsUnnestedAwaitOrYield(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      if (containsUnnestedAwaitOrYield(node[i])) return true;
    }
    return false;
  }

  const astNode = node as Node;
  if (typeof astNode.type !== "string") return false;

  switch (astNode.type) {
    case "AwaitExpression":
    case "YieldExpression":
      return true;
    case "ArrowFunctionExpression":
    case "FunctionExpression":
    case "ObjectMethod":
    case "ClassMethod":
    case "ClassPrivateMethod":
    case "FunctionDeclaration":
    case "ClassDeclaration":
    case "ClassExpression":
      return false;
  }

  const record = astNode as unknown as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key) || AST_METADATA_KEYS.has(key)) continue;
    if (containsUnnestedAwaitOrYield(record[key])) return true;
  }
  return false;
}

/**
 * Returns true if `node` contains a potentially reactive expression (call expression, member access,
 * or composite expression containing one) without crossing into inner function or JSX element scopes.
 */
function containsReactiveExpr(node: Node | null | undefined): boolean {
  if (!node) return false;
  switch (node.type) {
    case "ArrowFunctionExpression":
    case "FunctionExpression":
    case "JSXElement":
    case "JSXFragment":
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "BigIntLiteral":
    case "RegExpLiteral":
    case "Identifier":
    case "ThisExpression":
    case "Super":
      return false;

    case "CallExpression":
    case "OptionalCallExpression":
    case "MemberExpression":
    case "OptionalMemberExpression":
    case "TaggedTemplateExpression":
      return true;

    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSTypeAssertion":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "TSInstantiationExpression":
      return containsReactiveExpr(node.expression);

    case "BinaryExpression":
    case "LogicalExpression":
      return containsReactiveExpr(node.left) || containsReactiveExpr(node.right);

    case "UnaryExpression":
      return containsReactiveExpr(node.argument);

    case "ConditionalExpression":
      return (
        containsReactiveExpr(node.test) ||
        containsReactiveExpr(node.consequent) ||
        containsReactiveExpr(node.alternate)
      );

    case "TemplateLiteral":
      return node.expressions.some((expr) => containsReactiveExpr(expr));

    case "SequenceExpression":
      return node.expressions.some((expr) => containsReactiveExpr(expr));

    case "NewExpression":
      return (
        containsReactiveExpr(node.callee) ||
        node.arguments.some((arg) =>
          arg.type === "SpreadElement"
            ? containsReactiveExpr(arg.argument)
            : containsReactiveExpr(arg),
        )
      );

    case "ArrayExpression":
      return node.elements.some((el) =>
        el === null
          ? false
          : el.type === "SpreadElement"
            ? containsReactiveExpr(el.argument)
            : containsReactiveExpr(el),
      );

    case "ObjectExpression":
      return node.properties.some((prop) => {
        if (prop.type === "SpreadElement") return containsReactiveExpr(prop.argument);
        if (prop.type === "ObjectProperty") {
          return (
            (prop.computed && containsReactiveExpr(prop.key)) || containsReactiveExpr(prop.value)
          );
        }
        return false;
      });

    case "AssignmentExpression":
      return containsReactiveExpr(node.right);

    default:
      return false;
  }
}

function shouldWrapExpr(node: Node | null | undefined): boolean {
  return Boolean(node) && !containsUnnestedAwaitOrYield(node) && containsReactiveExpr(node);
}

function shouldSkipNonPrimitiveProp(name: string): boolean {
  return (
    EVENT_HANDLER_PROP_RE.test(name) ||
    RENDER_CALLBACK_PROP_RE.test(name) ||
    NON_REACTIVE_CALLBACK_OR_STRUCTURAL_PROPS.has(name) ||
    name.startsWith(GETTER_PREFIX)
  );
}

function collectStyleObjectWraps(obj: ObjectExpressionNode, addWrap: (node: Node) => void): void {
  const canSplitProperties = obj.properties.every(
    (prop) => prop.type === "ObjectProperty" && !prop.computed,
  );
  if (!canSplitProperties) {
    if (shouldWrapExpr(obj)) addWrap(obj);
    return;
  }
  for (const prop of obj.properties) {
    if (prop.type === "ObjectProperty" && shouldWrapExpr(prop.value)) {
      addWrap(prop.value);
    }
  }
}

function collectComponentAttributeWraps(
  attr: JSXAttributeNode,
  spec: ComponentSpec,
  addWrap: (node: Node) => void,
  addGetterPrefix: (offset: number) => void,
): void {
  if (attr.value?.type !== "JSXExpressionContainer") return;
  const expr = attr.value.expression;
  if (expr.type === "JSXEmptyExpression") return;
  if (attr.name.type !== "JSXIdentifier") return;

  const propName = attr.name.name;
  if (propName === "children") {
    if (!spec.reactiveChildren) {
      if (spec.kind === "ui-kit")
        collectNonPrimitiveAttributeGetters(attr, addWrap, addGetterPrefix);
      return;
    }
    if (expr.type === "ArrayExpression") {
      const hasSpread = expr.elements.some((el) => el?.type === "SpreadElement");
      if (!hasSpread) {
        for (const el of expr.elements) {
          if (el && shouldWrapExpr(el)) addWrap(el);
        }
        return;
      }
    }
    if (shouldWrapExpr(expr)) addWrap(expr);
    return;
  }

  if (!spec.reactiveProps.has(propName)) {
    if (spec.kind === "ui-kit") {
      collectNonPrimitiveAttributeGetters(attr, addWrap, addGetterPrefix);
    }
    return;
  }

  if (propName === "shape" && expr.type === "ObjectExpression" && spec.kind === "primitive") {
    // Keep the outer HudPath object static while making dynamic arc/sector `sweep` reactive.
    const canSplitShape = expr.properties.every(
      (prop) =>
        prop.type === "ObjectProperty" &&
        !prop.computed &&
        ((prop.key.type === "Identifier" && prop.key.name === "sweep") ||
          !shouldWrapExpr(prop.value)),
    );
    if (canSplitShape) {
      for (const prop of expr.properties) {
        if (
          prop.type === "ObjectProperty" &&
          prop.key.type === "Identifier" &&
          prop.key.name === "sweep" &&
          shouldWrapExpr(prop.value)
        ) {
          addWrap(prop.value);
        }
      }
      return;
    }
  }

  if (STYLE_OBJECT_PROPS.has(propName)) {
    if (expr.type === "ObjectExpression") {
      if (spec.kind === "primitive") {
        collectStyleObjectWraps(expr, addWrap);
      } else if (shouldWrapExpr(expr)) {
        addWrap(expr);
      }
      return;
    }
    if (propName === "style" && expr.type === "ArrayExpression") {
      const hasSpread = expr.elements.some((el) => el?.type === "SpreadElement");
      if (hasSpread) {
        if (shouldWrapExpr(expr)) addWrap(expr);
        return;
      }
      for (const el of expr.elements) {
        if (!el) continue;
        if (el.type === "ObjectExpression" && spec.kind === "primitive") {
          collectStyleObjectWraps(el, addWrap);
        } else if (shouldWrapExpr(el)) {
          addWrap(el);
        }
      }
      return;
    }
  }

  if (shouldWrapExpr(expr)) addWrap(expr);
}

function collectNonPrimitiveAttributeGetters(
  attr: JSXAttributeNode,
  addWrap: (node: Node) => void,
  addGetterPrefix: (offset: number) => void,
): void {
  if (attr.value?.type !== "JSXExpressionContainer") return;
  const expr = attr.value.expression;
  if (expr.type === "JSXEmptyExpression") return;
  if (attr.name.type !== "JSXIdentifier") return;

  const propName = attr.name.name;
  if (shouldSkipNonPrimitiveProp(propName)) return;
  if (!shouldWrapExpr(expr)) return;

  const nameStart = attr.name.start;
  if (nameStart == null) return;
  addGetterPrefix(nameStart);
  addWrap(expr);
}

function collectChildContainerWraps(
  children: readonly (JSXElementNode["children"][number] | JSXFragmentNode["children"][number])[],
  addWrap: (node: Node) => void,
): void {
  for (const child of children) {
    if (child.type !== "JSXExpressionContainer") continue;
    const expr = child.expression;
    if (expr.type === "JSXEmptyExpression") continue;
    if (shouldWrapExpr(expr)) addWrap(expr);
  }
}

function applyEdits(
  source: string,
  spans: readonly WrapSpan[],
  getterPrefixes: readonly number[],
  replacements: readonly InsertionEdit[],
): string {
  // Validate non-overlapping wrap spans (strict nesting or disjoint).
  const ordered = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const stack: WrapSpan[] = [];
  for (const span of ordered) {
    while (stack.length > 0 && stack[stack.length - 1]!.end <= span.start) {
      stack.pop();
    }
    if (stack.length > 0 && span.end > stack[stack.length - 1]!.end) {
      throw new Error(`[build] overlapping TSX auto-reactive edit span ${span.start}..${span.end}`);
    }
    stack.push(span);
  }

  const insertions: InsertionEdit[] = [...replacements];
  for (const span of spans) {
    insertions.push({ offset: span.start, text: "() => (", order: 1 });
    insertions.push({ offset: span.end, text: ")", order: 0 });
  }
  for (const offset of getterPrefixes) {
    insertions.push({ offset, text: GETTER_PREFIX, order: 2 });
  }
  insertions.sort((a, b) => b.offset - a.offset || a.order - b.order);

  let out = source;
  for (const ins of insertions) {
    out = out.slice(0, ins.offset) + ins.text + out.slice(ins.end ?? ins.offset);
  }
  return out;
}

function resolveComponentForOpeningElement(
  path: NodePath<JSXOpeningElementNode>,
  componentBindings: ReadonlyMap<Binding, ComponentSpec>,
  namespaceBindings: ReadonlyMap<Binding, ReadonlyMap<string, ComponentSpec>>,
): ComponentSpec | undefined {
  const name = path.node.name;
  if (name.type === "JSXIdentifier") {
    const binding = path.scope.getBinding(name.name);
    return binding ? componentBindings.get(binding) : undefined;
  }
  if (name.type === "JSXMemberExpression" && name.object.type === "JSXIdentifier") {
    const binding = path.scope.getBinding(name.object.name);
    const table = binding ? namespaceBindings.get(binding) : undefined;
    return table?.get(name.property.name);
  }
  return undefined;
}

/**
 * Compile-time JSX auto-reactive transform for Takten UI `.tsx`/`.jsx` modules.
 *
 * - For known `@takten/ui` primitives, wraps reactive `Reactive<T>` prop expressions, reactive
 *   `style` object properties, and display container/text expression children into `() => (...)`
 *   getter thunks while leaving non-reactive props (`autoFocus`, `interaction`, `enter`,
 *   `revealDuration`, `cases`, `Provide.value`), `Bindable` signals, and render-callback children
 *   untouched.
 * - For custom TSX components and `@takten/ui-kit` widgets, turns reactive prop expressions into
 *   lazy `__takten_get_<prop>` getter descriptors resolved on `props` by `@takten/ui/jsx-runtime`,
 *   preserving plain property values (`props.hp * 2`), `Bindable` signals, and callbacks.
 * - Bails out on any expression containing unnested `await` or `yield`, and never inserts or
 *   deletes newlines so `jsxDEV` `debugSource` line numbers match the original source 1:1.
 */
export function transformTsxAutoReactive(
  source: string,
  filename: string,
  options: TsxAutoReactiveOptions = {},
): TsxAutoReactiveResult {
  if (!(TSX_FILE_RE.test(filename) && source.includes("<")) && !source.includes("iconPath")) {
    return { code: source, changed: false };
  }

  const ast = parse(source, {
    sourceType: "module",
    plugins: TSX_FILE_RE.test(filename) ? parserPluginsFor(filename) : ["typescript"],
  });

  if (!isEligibleTaktenJsxFile(ast, options.assumeTaktenJsxRuntime === true)) {
    return { code: source, changed: false };
  }

  const replacements: InsertionEdit[] = [];
  const iconBindings = new Set<Binding>();
  const replace = (node: Node, code: string) => {
    const offset = node.start!,
      end = node.end!;
    const newlines = source.slice(offset, end).match(/\n/g)?.length ?? 0;
    replacements.push({ offset, end, text: code + "\n".repeat(newlines), order: 0 });
  };
  const compileLiteral = (value: Node, jsx: boolean) => {
    if (value.type !== "StringLiteral") return;
    const { commands, subpaths } = compileVectorPath(value.value, { source: filename });
    const contours = subpaths.map(
      ({ points, closed }) =>
        "{points:new Float32Array([" + points.join(",") + "]),closed:" + closed + "}",
    );
    const numeric =
      "{commands:" + JSON.stringify(commands) + ",subpaths:[" + contours.join(",") + "]}";
    replace(value, jsx ? "{" + numeric + "}" : numeric);
  };
  const componentBindings = new Map<Binding, ComponentSpec>();
  const namespaceBindings = new Map<Binding, ReadonlyMap<string, ComponentSpec>>();
  const spans: WrapSpan[] = [];
  const seenSpans = new Set<string>();
  const getterPrefixes: number[] = [];
  const seenGetters = new Set<number>();

  const addWrap = (node: Node): void => {
    const start = node.start;
    const end = node.end;
    if (start == null || end == null || end <= start) return;
    const key = `${start}:${end}`;
    if (seenSpans.has(key)) return;
    seenSpans.add(key);
    spans.push({ start, end });
  };

  const addGetterPrefix = (offset: number): void => {
    if (seenGetters.has(offset)) return;
    seenGetters.add(offset);
    getterPrefixes.push(offset);
  };

  traverse(ast, {
    Program(programPath) {
      for (const stmtPath of programPath.get("body")) {
        if (!stmtPath.isImportDeclaration()) continue;
        const decl = stmtPath.node;
        if (decl.importKind === "type") continue;
        const table = isTaktenUiEntry(decl.source.value)
          ? TAKTEN_PRIMITIVES
          : isTaktenUiKitEntry(decl.source.value)
            ? TAKTEN_UI_KIT_COMPONENTS
            : undefined;
        if (!table) continue;

        for (const spec of decl.specifiers) {
          if (spec.type === "ImportSpecifier" && spec.importKind !== "type") {
            const imported =
              spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
            if (imported === "iconPath" && table === TAKTEN_PRIMITIVES) {
              const binding = programPath.scope.getBinding(spec.local.name);
              if (binding) iconBindings.add(binding);
            }
            const component = table.get(imported);
            if (!component) continue;
            const binding = programPath.scope.getBinding(spec.local.name);
            if (binding) componentBindings.set(binding, component);
          } else if (spec.type === "ImportNamespaceSpecifier") {
            const binding = programPath.scope.getBinding(spec.local.name);
            if (binding) namespaceBindings.set(binding, table);
          }
        }
      }
    },

    CallExpression(path) {
      const { callee, arguments: args } = path.node;
      const [literal, box] = args;
      if (
        args.length !== 2 ||
        literal?.type !== "StringLiteral" ||
        box?.type !== "ObjectExpression"
      )
        return;
      const binding = callee.type === "Identifier" ? path.scope.getBinding(callee.name) : undefined;
      const namespaced =
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.object.type === "Identifier" &&
        callee.property.type === "Identifier" &&
        callee.property.name === "iconPath" &&
        namespaceBindings.get(path.scope.getBinding(callee.object.name)!) === TAKTEN_PRIMITIVES;
      if (!namespaced && !(binding && iconBindings.has(binding))) return;
      const fields = new Map<string, number>();
      for (const prop of box.properties) {
        if (prop.type !== "ObjectProperty" || prop.computed || prop.key.type !== "Identifier")
          return;
        const val = prop.value;
        if (val.type === "NumericLiteral") fields.set(prop.key.name, val.value);
        else if (
          val.type === "UnaryExpression" &&
          val.operator === "-" &&
          val.argument.type === "NumericLiteral"
        )
          fields.set(prop.key.name, -val.argument.value);
        else return;
      }
      const x = fields.get("x"),
        y = fields.get("y"),
        width = fields.get("width"),
        height = fields.get("height");
      if (x === undefined || y === undefined || width === undefined || height === undefined) return;
      replace(
        path.node,
        "(" +
          JSON.stringify(
            compileIconPath(literal.value, { x, y, width, height }, { source: filename }).icon,
          ) +
          ")",
      );
    },
    JSXOpeningElement(path) {
      const component = resolveComponentForOpeningElement(
        path,
        componentBindings,
        namespaceBindings,
      );
      for (const attr of path.node.attributes) {
        if (attr.type !== "JSXAttribute") continue;
        if (
          component === TAKTEN_PRIMITIVES.get("Vector") &&
          attr.name.type === "JSXIdentifier" &&
          attr.value
        ) {
          const value =
            attr.value.type === "JSXExpressionContainer" ? attr.value.expression : attr.value;
          if (attr.name.name === "d") compileLiteral(value, attr.value.type === "StringLiteral");
          if (attr.name.name === "shape" && value.type === "ObjectExpression") {
            for (const prop of value.properties)
              if (
                prop.type === "ObjectProperty" &&
                !prop.computed &&
                prop.key.type === "Identifier" &&
                prop.key.name === "d"
              )
                compileLiteral(prop.value, false);
          }
        }
        if (component) {
          collectComponentAttributeWraps(attr, component, addWrap, addGetterPrefix);
        } else {
          collectNonPrimitiveAttributeGetters(attr, addWrap, addGetterPrefix);
        }
      }
    },

    JSXElement: {
      exit(path) {
        const openingPath = path.get("openingElement");
        const component = resolveComponentForOpeningElement(
          openingPath,
          componentBindings,
          namespaceBindings,
        );
        if (component?.reactiveChildren) {
          collectChildContainerWraps(path.node.children, addWrap);
        }
      },
    },

    JSXFragment: {
      exit(path) {
        collectChildContainerWraps(path.node.children, addWrap);
      },
    },
  });

  if (spans.length === 0 && getterPrefixes.length === 0 && replacements.length === 0) {
    return { code: source, changed: false };
  }

  return {
    code: applyEdits(source, spans, getterPrefixes, replacements),
    changed: true,
  };
}

function safeRealpath(path: string): string {
  try {
    return existsSync(path) ? realpathSync(path) : resolve(path);
  } catch {
    return resolve(path);
  }
}

function isInsideDir(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

export interface ProjectUiSourceTransformPluginOptions {
  readonly project: Project;
  readonly hotMountMode?: UiHotMountTransformMode;
  readonly platform?: string;
  readonly given?: Readonly<Record<string, string | Uint8Array>>;
  readonly keepRead?: Map<string, Uint8Array>;
  readonly warnings?: Problem[];
  readonly assumeTaktenJsxRuntime?: boolean;
  /**
   * When true (used by Bun 1.5 TS-direct AOT builds), lowers auto-reactive `.tsx`/`.jsx` output
   * (which introduces synthetic `__takten_get_*` props and reactive arrow wrappers) to ESM JS so
   * AOT's TypeScript checker does not reject lowered JSX while keeping `.ts` simulation files typed.
   */
  readonly transpileJsxForAot?: boolean;
}

const AOT_TSX_TSCONFIG = JSON.stringify({
  compilerOptions: {
    jsx: "react-jsx",
    jsxImportSource: "@takten/ui",
  },
});

/**
 * Bun build plugin that applies `transformUiHotMountSource` (when `hotMountMode` is set) and
 * `transformTsxAutoReactive` across project source files in a single `onLoad` pass so transforms
 * compose without short-circuiting each other or `keepRead`.
 */
export function tsxAutoReactivePlugin(
  options: ProjectUiSourceTransformPluginOptions,
): Bun.BunPlugin {
  const realRoot = safeRealpath(options.project.root);
  const realNodeModules = safeRealpath(join(options.project.root, "node_modules"));
  const realTakten = safeRealpath(join(options.project.root, ".takten"));

  return {
    name: "takten-tsx-auto-reactive",
    setup(build) {
      build.onLoad({ filter: SOURCE_FILE_RE }, async ({ path, loader }) => {
        const realPath = safeRealpath(path);
        if (
          !isInsideDir(realPath, realRoot) ||
          isInsideDir(realPath, realNodeModules) ||
          isInsideDir(realPath, realTakten)
        ) {
          return undefined;
        }

        const isTsx = TSX_FILE_RE.test(realPath);
        const mayHotMount = options.hotMountMode !== undefined;

        const known = options.given?.[path] ?? options.given?.[realPath];
        let rawBytes: Uint8Array | undefined;
        let sourceText: string;
        if (known !== undefined) {
          sourceText = typeof known === "string" ? known : new TextDecoder().decode(known);
        } else {
          rawBytes = await Bun.file(path).bytes();
          sourceText = new TextDecoder().decode(rawBytes);
        }

        const needsHotMount =
          mayHotMount &&
          (sourceText.includes("mountHot") ||
            (options.hotMountMode === "dev" &&
              (sourceText.includes(".mount(") ||
                sourceText.includes(".system(") ||
                (isTsx && sourceText.includes("signal")))) ||
            (options.hotMountMode === "production" && sourceText.includes("hotSignal")));
        const needsTsx = (isTsx && sourceText.includes("<")) || sourceText.includes("iconPath");
        if (!needsHotMount && !needsTsx) {
          return undefined;
        }

        let changed = false;
        let tsxChanged = false;

        if (needsHotMount && options.hotMountMode !== undefined) {
          const hotResult = transformUiHotMountSource({
            project: options.project,
            filePath: realPath,
            code: sourceText,
            mode: options.hotMountMode,
            ...(options.platform !== undefined && { platform: options.platform }),
            ...(options.given !== undefined && { inMemoryFiles: options.given }),
          });
          if (options.warnings && hotResult.warnings.length > 0) {
            options.warnings.push(...hotResult.warnings);
          }
          if (hotResult.changed) {
            sourceText = hotResult.code;
            changed = true;
          }
        }

        if (needsTsx) {
          const tsxResult = transformTsxAutoReactive(sourceText, realPath, {
            assumeTaktenJsxRuntime: options.assumeTaktenJsxRuntime ?? true,
          });
          if (tsxResult.changed) {
            sourceText = tsxResult.code;
            changed = true;
            tsxChanged = isTsx;
          }
        }

        if (!changed) {
          return undefined;
        }
        if (options.keepRead && rawBytes !== undefined) {
          options.keepRead.set(path, rawBytes);
        }
        if (tsxChanged && options.transpileJsxForAot) {
          const transpiler = new Bun.Transpiler({
            loader: loader === "jsx" ? "jsx" : "tsx",
            autoImportJSX: true,
            tsconfig: AOT_TSX_TSCONFIG,
          });
          return { contents: transpiler.transformSync(sourceText), loader: "js" };
        }
        return { contents: sourceText, loader };
      });
    },
  };
}
