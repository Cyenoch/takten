import type { DataSet } from "@takten/commands";
import {
  extractParamContract,
  parseMessage,
  validateOverlay,
  validateSceneMessageParams,
  validateTranslationCatalog,
  type CatalogContract,
  type MessageParamContract,
} from "@takten/i18n/compiler";
import {
  compareKeys,
  DocumentError,
  eachComponentIn,
  isObject,
  jsonPointer,
  own,
  resolveDocument,
  type ComponentRegistry,
  type DocumentSet,
  type JsonObject,
} from "@takten/scene";
import { matchesMessageContract, type MessageParamSpec } from "@takten/tables/schema";
import type { TsCodeRefSnapshot } from "@takten/tools-host/lsp";

import { placeOf } from "./changes";
import { refKeysOf, type ContentMeta } from "./contentState";
import type { Problem } from "./editor";

function decodePointerSegment(segment: string): string {
  return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

/** Parses a JSON pointer like `/rowId/column` or `/messageKey` into cell focus coordinates. */
export function cellFocusFromPointer(
  path: string,
): { readonly rowId: string; readonly column?: string } | null {
  if (!path.startsWith("/") || path.length <= 1) return null;
  const parts = path.slice(1).split("/").map(decodePointerSegment);
  const rowId = parts[0];
  if (!rowId) return null;
  const column = parts[1];
  return column !== undefined && column !== "" ? { rowId, column } : { rowId };
}

function stringEntriesOf(value: unknown): readonly string[] {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item !== "");
  }
  return [];
}

/**
 * Computes real-time cross-file diagnostics across the entire live edit session:
 * - Broken foreign keys (`col.ref`) across managed CSV tables;
 * - Invalid/missing `col.message` keys & parameter contract mismatches;
 * - Invalid source messages, unknown translation/overlay keys, and ICU syntax/param issues;
 * - Broken scene/prefab `Text2D` (`message === true`) keys, missing/extra params, invalid JSON,
 *   and out-of-range dates (`|v| > 8.64e15`);
 * - Missing template-expanded message keys reported by `TsCodeRefSnapshot`.
 */
export function computeCrossFileDiagnostics(options: {
  readonly documents: DocumentSet;
  readonly data: DataSet;
  readonly registry: ComponentRegistry;
  readonly meta: ContentMeta;
  readonly codeRefSnapshot?: TsCodeRefSnapshot | null;
}): readonly Problem[] {
  const { documents, data, registry, meta, codeRefSnapshot } = options;
  const problems: Problem[] = [];

  // 1. Extract live source message contract (if i18n is configured).
  let sourceContract: CatalogContract | null = null;
  if (meta.i18n) {
    const sourceData = data.get(meta.i18n.sourceFile);
    if (isObject(sourceData)) {
      const contract: Record<string, MessageParamContract> = Object.create(null) as Record<
        string,
        MessageParamContract
      >;
      for (const key of Object.keys(sourceData).sort(compareKeys)) {
        const text = sourceData[key];
        if (typeof text !== "string") {
          problems.push({
            file: meta.i18n.sourceFile,
            path: jsonPointer([key]),
            message: "expected a string message",
            severity: "error",
          });
          continue;
        }
        try {
          contract[key] = extractParamContract(parseMessage(text));
        } catch (cause) {
          problems.push({
            file: meta.i18n.sourceFile,
            path: jsonPointer([key]),
            message: cause instanceof Error ? cause.message : String(cause),
            severity: "error",
          });
        }
      }
      sourceContract = contract;

      // Validate target locale translations against live source contract.
      for (const locale of meta.i18n.locales) {
        const file = meta.i18n.files[locale];
        if (!file) continue;
        const raw = data.get(file);
        if (!isObject(raw)) continue;
        for (const diag of validateTranslationCatalog(contract, raw, { locale, file })) {
          problems.push({
            file,
            path: diag.key !== undefined ? jsonPointer([diag.key]) : "",
            message: diag.message,
            severity: "error",
          });
        }
      }

      // Validate target overlays against frozen source contract.
      for (const overlays of Object.values(meta.i18n.targetOverlays)) {
        for (const [locale, file] of Object.entries(overlays)) {
          const raw = data.get(file);
          if (!isObject(raw)) continue;
          const isSourceLocale = locale === meta.i18n.source;
          for (const diag of validateOverlay(contract, raw, { locale, isSourceLocale, file })) {
            problems.push({
              file,
              path: diag.key !== undefined ? jsonPointer([diag.key]) : "",
              message: diag.message,
              severity: "error",
            });
          }
        }
      }
    }
  }

  // 2. Collect live row IDs per managed table and validate cross-table refs & `col.message`.
  const rowIdsByTable = new Map<string, ReadonlySet<string>>();
  for (const table of meta.tables) {
    const raw = data.get(table.file);
    if (isObject(raw)) {
      rowIdsByTable.set(table.name, new Set(Object.keys(raw)));
    }
  }

  for (const table of meta.tables) {
    const raw = data.get(table.file);
    if (!isObject(raw)) continue;
    const refCols = table.columns.filter((col) => col.refTable !== undefined);
    const msgCols = table.columns.filter(
      (col) => col.kind === "message" || (col.kind === "list" && col.item?.kind === "message"),
    );
    if (refCols.length === 0 && msgCols.length === 0) continue;

    // Explicitly flag missing/unloaded `col.ref` target tables instead of silently skipping.
    const missingRefCols = new Set<string>();
    for (const col of refCols) {
      if (rowIdsByTable.has(col.refTable!)) continue;
      missingRefCols.add(col.name);
      let emitted = false;
      for (const rowId of Object.keys(raw).sort(compareKeys)) {
        const row = raw[rowId];
        if (!isObject(row)) continue;
        for (const refId of refKeysOf(row[col.name])) {
          emitted = true;
          problems.push({
            file: table.file,
            path: jsonPointer([rowId, col.name]),
            message: `target table "${col.refTable}" is missing or unloaded (referenced "${refId}")`,
            severity: "error",
          });
        }
      }
      if (!emitted) {
        problems.push({
          file: table.file,
          path: "",
          message: `target table "${col.refTable}" referenced by column "${col.name}" is missing or unloaded`,
          severity: "error",
        });
      }
    }

    for (const rowId of Object.keys(raw).sort(compareKeys)) {
      const row = raw[rowId];
      if (!isObject(row)) continue;

      for (const col of refCols) {
        if (missingRefCols.has(col.name)) continue;
        const targetIds = rowIdsByTable.get(col.refTable!)!;
        for (const refId of refKeysOf(row[col.name])) {
          if (!targetIds.has(refId)) {
            problems.push({
              file: table.file,
              path: jsonPointer([rowId, col.name]),
              message: `unknown reference "${refId}" in table "${col.refTable}"`,
              severity: "error",
            });
          }
        }
      }

      if (sourceContract) {
        for (const col of msgCols) {
          for (const key of stringEntriesOf(row[col.name])) {
            if (!Object.hasOwn(sourceContract, key)) {
              problems.push({
                file: table.file,
                path: jsonPointer([rowId, col.name]),
                message: `unknown message key "${key}"`,
                severity: "error",
              });
              continue;
            }
            const actualParams = sourceContract[key]!;
            const expectedSpec = col.messageParams as MessageParamSpec | undefined;
            if (!matchesMessageContract(expectedSpec, actualParams)) {
              const expectedDesc =
                expectedSpec && Object.keys(expectedSpec).length > 0
                  ? Object.entries(expectedSpec)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join(", ")
                  : "no parameters";
              const actualDesc =
                Object.keys(actualParams).length > 0
                  ? Object.entries(actualParams)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join(", ")
                  : "no parameters";
              problems.push({
                file: table.file,
                path: jsonPointer([rowId, col.name]),
                message: `message "${key}" expects (${actualDesc}), but column "${col.name}" provides (${expectedDesc})`,
                severity: "error",
              });
            }
          }
        }
      }
    }
  }

  // 3. Validate scene & prefab `Text2D` (`message === true`) keys & JSON `params` (including
  //    prefab-inherited `message: true` fields resolved via `resolveDocument` and date bounds).
  if (sourceContract) {
    const checkMessageComponent = (
      file: string,
      component: string,
      fields: JsonObject,
      path: readonly string[],
    ): void => {
      const type = registry.get(component);
      if (!type) return;
      const msgField = type.fields.get("message");
      const textField = type.fields.get("text");
      if (!msgField || !textField) return;
      const isMessage = own(fields, "message")
        ? fields["message"] === true
        : msgField.default === true;
      if (!isMessage) return;
      const key = own(fields, "text")
        ? fields["text"]
        : typeof textField.default === "string"
          ? textField.default
          : undefined;
      if (typeof key !== "string") return;
      const paramsField = type.fields.get("params");
      const rawParams = own(fields, "params")
        ? fields["params"]
        : typeof paramsField?.default === "string"
          ? paramsField.default
          : undefined;
      const paramsJson = typeof rawParams === "string" ? rawParams : undefined;
      for (const issue of validateSceneMessageParams(sourceContract, key, paramsJson)) {
        const targetField = issue.code === "missing-key" ? "text" : "params";
        problems.push({
          file,
          path: jsonPointer([...path, targetField]),
          message: `${component}: ${issue.message}`,
          severity: "error",
        });
      }
    };

    for (const [file, doc] of [...documents].sort(([a], [b]) => compareKeys(a, b))) {
      let resolved;
      try {
        resolved = resolveDocument(documents, registry, file);
      } catch (error) {
        if (!(error instanceof DocumentError)) throw error;
        // Fallback for documents that fail structural resolution (whose own errors are reported elsewhere).
        eachComponentIn(doc, (component, fields, path) =>
          checkMessageComponent(file, component, fields, path),
        );
        continue;
      }

      const sourcePaths = new Map<string, readonly string[]>();
      eachComponentIn(doc, (component, _fields, path) => {
        const place = placeOf(path);
        let entityId = place.entity;
        for (let depth = 0; depth < 32 && resolved.instances.has(entityId); depth++) {
          entityId = resolved.instances.get(entityId)!;
        }
        sourcePaths.set(`${entityId}\0${component}`, path);
      });

      for (const entity of resolved.entities.values()) {
        for (const component of Object.keys(entity.components).sort(compareKeys)) {
          const ownPath = sourcePaths.get(`${entity.id}\0${component}`);
          // Inherited entities unchanged by this document are validated once in their owning prefab.
          if (entity.inherited !== null && ownPath === undefined) continue;
          const path = ownPath ?? ["entities", entity.id, component];
          checkMessageComponent(file, component, entity.components[component]!, path);
        }
      }
    }
  }

  // 4. Surface missing template-expanded message keys detected in TS code by LSP.
  for (const missing of codeRefSnapshot?.missingMessageKeys ?? []) {
    problems.push({
      file: missing.location.file,
      path: `L${missing.location.line}:${missing.location.column}`,
      message: `missing message key "${missing.key}" expanded from template in code`,
      severity: "warning",
    });
  }

  return problems;
}
