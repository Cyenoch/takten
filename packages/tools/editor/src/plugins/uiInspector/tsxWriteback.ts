import type { EditorService } from "../../client/editor";
import type {
  UiStyleWritebackAdapter,
  UiStyleWritebackResult,
  UiStyleWritebackTarget,
} from "./codeFormat";

export const TSX_UI_WRITEBACK_ENDPOINT = "/_editor/ui/writeback";

interface UiWritebackResponseBody {
  readonly applied?: unknown;
  readonly message?: unknown;
  readonly error?: unknown;
}

export function isTsxSourcePath(file: string): boolean {
  return file.trim().toLowerCase().endsWith(".tsx");
}

function normalizeUiSourcePath(file: string): string {
  return file.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function parseWritebackResponse(data: unknown, fallbackError: string): UiStyleWritebackResult {
  if (data !== null && typeof data === "object") {
    const body = data as UiWritebackResponseBody;
    if (typeof body.applied === "boolean") {
      return {
        applied: body.applied,
        message:
          typeof body.message === "string" && body.message.length > 0
            ? body.message
            : body.applied
              ? "Style written back to TSX source."
              : fallbackError,
      };
    }
    if (typeof body.error === "string" && body.error.length > 0) {
      return { applied: false, message: body.error };
    }
  }
  return { applied: false, message: fallbackError };
}

/**
 * Built-in `UiStyleWritebackAdapter` that persists live UI Inspector style overrides back
 * into static `style={{ ... }}` object literals in `.tsx` source files via AST patching.
 */
export function createTsxUiWritebackAdapter(): UiStyleWritebackAdapter {
  return {
    id: "builtin.tsx-ast",
    title: "Apply to .tsx",
    order: 10,
    canWriteBack(target: UiStyleWritebackTarget): boolean {
      const file = target.debugSource?.file;
      return typeof file === "string" && isTsxSourcePath(file);
    },
    async writeBack(
      target: UiStyleWritebackTarget,
      editor: EditorService,
    ): Promise<UiStyleWritebackResult> {
      const source = target.debugSource;
      if (!source || !isTsxSourcePath(source.file)) {
        return {
          applied: false,
          message: "Selected UI node has no .tsx debugSource location.",
        };
      }
      if (
        !Number.isInteger(source.line) ||
        source.line < 1 ||
        !Number.isInteger(source.column) ||
        source.column < 0
      ) {
        return {
          applied: false,
          message: `Invalid TSX debugSource location (${source.file}:${source.line}:${source.column}).`,
        };
      }

      const payload = {
        file: normalizeUiSourcePath(source.file),
        line: source.line,
        column: source.column,
        overrides: target.overrides,
      };

      try {
        const service = editor.service as {
          requestJson?: (
            method: "GET" | "POST",
            path: string,
            body?: unknown,
          ) => Promise<{ ok: boolean; status: number; data: unknown; text: string }>;
          post: (path: string, body: unknown) => Promise<unknown>;
        };
        if (typeof service.requestJson === "function") {
          const response = await service.requestJson("POST", TSX_UI_WRITEBACK_ENDPOINT, payload);
          const fallback =
            response.text.trim().length > 0
              ? response.text.trim()
              : `Writeback failed with HTTP ${response.status}.`;
          const parsed = parseWritebackResponse(response.data, fallback);
          if (!response.ok && parsed.applied) {
            return { applied: false, message: fallback };
          }
          return parsed;
        }
        const data = await service.post(TSX_UI_WRITEBACK_ENDPOINT, payload);
        return parseWritebackResponse(data, "Unexpected TSX writeback response.");
      } catch (error) {
        return {
          applied: false,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
