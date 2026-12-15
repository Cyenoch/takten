import { isJsxElement, JSX_TAG, type UiChild } from "./element";
import { Fragment, jsx, normalizeJsxProps, type JSX, type JsxComponent } from "./jsx-runtime";
import { materializeJsx } from "./mount";
import { isUiNode } from "./node";

export { Fragment };
export type { JSX };

export interface JsxDevSource {
  readonly fileName?: string;
  readonly lineNumber?: number;
  readonly columnNumber?: number;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
}

export function jsxDEV<P extends object>(
  type: JsxComponent<P>,
  props: P,
  key?: string,
  _isStaticChildren?: boolean,
  source?: JsxDevSource,
  _self?: unknown,
): UiChild {
  if ((type as unknown) === Fragment) return (props as { readonly children?: UiChild }).children;
  const file = source?.fileName ?? source?.file;
  const line = source?.lineNumber ?? source?.line;
  const column = source?.columnNumber ?? source?.column;
  const debugSource =
    file !== undefined && line !== undefined && column !== undefined
      ? { file, line, column }
      : undefined;
  if (!debugSource) return jsx(type, props, key);

  const normalizedProps = normalizeJsxProps(type, props);
  const wrapped: JsxComponent<Record<string, unknown>> = (resolvedProps) => {
    let result = (type as (props: Record<string, unknown>) => UiChild)(resolvedProps);
    while (result !== null && typeof result === "object" && isJsxElement(result)) {
      result = materializeJsx(result);
    }
    if (isUiNode(result) && result.debugSource === undefined) {
      result.debugSource = debugSource;
    }
    return result;
  };
  return {
    [JSX_TAG]: wrapped as (props: never) => UiChild,
    props: normalizedProps,
  };
}
