import * as stylex from "@stylexjs/stylex";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { DataRepairSaveFile, DataRepairSaveResponse, DataRepairState } from "../../client/api";
import { Badge, Button, Empty, Icon, RowButton, shared } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { parseCsvPreview, serializeCsvPreview, updateCsvPreviewCell } from "./csvPreview";
import {
  INITIAL_REPAIR_MODEL,
  acceptLatestRepairBaselines,
  applyRefreshedRepairState,
  applyRepairLoadError,
  applyRepairSaveResponse,
  beginRepairLoading,
  buildRepairSavePayload,
  discardRepairDraft,
  updateRepairDraft,
  type RepairModel,
} from "./repairState";

const TOKEN_KEY = "takten-editor.token";

type EditorMode = "grid" | "raw";

export interface DataRepairViewProps {
  /** Bearer token for `/api/repair/*`; defaults to `sessionStorage["takten-editor.token"]`. */
  readonly token?: string;
  /** Optional custom state fetcher for tests; defaults to authenticated `GET /api/repair/state`. */
  readonly onLoadState?: () => Promise<DataRepairState>;
  /** Optional custom save callback for tests; defaults to authenticated `POST /api/repair/save`. */
  readonly onSave?: (files: readonly DataRepairSaveFile[]) => Promise<DataRepairSaveResponse>;
  /** Called once files validate and the workbench is ready to resume (receives authenticated `redirectUrl` if provided). */
  readonly onRecovered?: (redirectUrl?: string) => void;
}

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
    backgroundColor: color.frame,
    color: color.ink,
    fontFamily: font.ui,
    fontSize: size.text,
  },
  header: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.l,
    paddingInline: space.xl,
    paddingBlock: space.l,
    backgroundColor: color.panel,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  headerInfo: {
    flexGrow: 1,
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: 2,
  },
  headerTitleRow: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
  },
  headerTitle: {
    fontWeight: font.strong,
    fontSize: 14,
  },
  reasonText: {
    color: color.error,
    fontSize: size.small,
    overflowWrap: "anywhere",
  },
  statusError: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.m,
    paddingInline: space.xl,
    paddingBlock: space.m,
    backgroundColor: color.runSoft,
    color: color.error,
    fontSize: size.small,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  statusConflict: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: space.m,
    paddingInline: space.xl,
    paddingBlock: space.m,
    backgroundColor: color.runSoft,
    color: color.warning,
    fontSize: size.small,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  statusRow: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
    minWidth: 0,
  },
  statusActions: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    flexShrink: 0,
  },
  statusOk: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.m,
    paddingInline: space.xl,
    paddingBlock: space.m,
    backgroundColor: color.accentSoft,
    color: color.accent,
    fontSize: size.small,
    fontWeight: font.strong,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  body: {
    flex: "1 1 0",
    minHeight: 0,
    display: "grid",
    gridTemplateColumns: "260px minmax(0, 1fr)",
    gap: size.gap,
    padding: size.gap,
  },
  sidebar: {
    display: "flex",
    flexDirection: "column",
    minHeight: 0,
    borderRadius: radius.panel,
    backgroundColor: color.panel,
    overflow: "hidden",
  },
  sideHead: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    paddingInline: space.xl,
    paddingBlock: space.l,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
  },
  fileList: {
    flex: "1 1 0",
    minHeight: 0,
    overflowY: "auto",
    padding: space.s,
    display: "flex",
    flexDirection: "column",
    gap: 2,
  },
  dotError: {
    flexShrink: 0,
    width: 7,
    height: 7,
    borderRadius: "50%",
    backgroundColor: color.error,
  },
  dotDirty: {
    flexShrink: 0,
    width: 7,
    height: 7,
    borderRadius: "50%",
    backgroundColor: color.accent,
  },
  kindTag: {
    flexShrink: 0,
    paddingInline: space.s,
    borderRadius: 4,
    backgroundColor: color.field,
    color: color.muted,
    fontSize: 10,
  },
  missingTag: {
    flexShrink: 0,
    paddingInline: space.s,
    borderRadius: 4,
    backgroundColor: color.runSoft,
    color: color.warning,
    fontSize: 10,
  },
  main: {
    display: "flex",
    flexDirection: "column",
    minHeight: 0,
    borderRadius: radius.panel,
    backgroundColor: color.panel,
    overflow: "hidden",
  },
  fileBar: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.m,
    paddingInline: space.xl,
    paddingBlock: space.m,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  filePath: {
    fontFamily: font.code,
    fontWeight: font.strong,
    fontSize: size.small,
  },
  fileErrorBox: {
    flexShrink: 0,
    display: "flex",
    alignItems: "flex-start",
    gap: space.m,
    paddingInline: space.xl,
    paddingBlock: space.m,
    backgroundColor: color.runSoft,
    color: color.error,
    fontSize: size.small,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  },
  editorArea: {
    flex: "1 1 0",
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
  },
  frozenArea: {
    opacity: 0.72,
    pointerEvents: "none",
  },
  rawTextarea: {
    flex: "1 1 0",
    width: "100%",
    height: "100%",
    boxSizing: "border-box",
    padding: space.xl,
    borderWidth: 0,
    outline: "none",
    resize: "none",
    backgroundColor: color.panel,
    color: color.ink,
    fontFamily: font.code,
    fontSize: 12,
    lineHeight: 1.55,
    tabSize: 2,
  },
  gridWrap: {
    flex: "1 1 0",
    minHeight: 0,
    overflow: "auto",
  },
  gridTable: {
    borderCollapse: "collapse",
    width: "max-content",
    minWidth: "100%",
    fontSize: size.text,
  },
  th: {
    position: "sticky",
    top: 0,
    zIndex: 2,
    paddingInline: space.m,
    paddingBlock: space.s,
    textAlign: "start",
    backgroundColor: color.panel,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    borderRightWidth: 1,
    borderRightStyle: "solid",
    borderRightColor: color.line,
    whiteSpace: "nowrap",
  },
  td: {
    padding: 0,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    borderRightWidth: 1,
    borderRightStyle: "solid",
    borderRightColor: color.line,
    minWidth: 120,
  },
  tdLine: {
    paddingInline: space.m,
    color: color.muted,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
    textAlign: "end",
    width: 44,
    minWidth: 44,
  },
  tdMismatch: {
    backgroundColor: color.runSoft,
  },
  cellInput: {
    width: "100%",
    height: 28,
    boxSizing: "border-box",
    paddingInline: space.m,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: color.ink,
    fontFamily: font.ui,
    fontSize: size.text,
    outlineWidth: 2,
    outlineStyle: { default: "none", ":focus": "solid" },
    outlineColor: color.accent,
    outlineOffset: -2,
  },
  parseFallback: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.l,
    padding: space.xl,
    color: color.warning,
  },
  modeSwitch: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
  },
});

function readAuthToken(explicit?: string): string {
  if (explicit !== undefined) return explicit;
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

function authHeaders(token: string, json = false): Record<string, string> {
  return {
    ...(token !== "" ? { Authorization: `Bearer ${token}` } : {}),
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

function isStructuredSaveResponse(value: unknown): value is DataRepairSaveResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "recovered" in value &&
    typeof (value as DataRepairSaveResponse).recovered === "boolean" &&
    "state" in value &&
    typeof (value as DataRepairSaveResponse).state === "object" &&
    (value as DataRepairSaveResponse).state !== null
  );
}

function handoffRecovered(redirectUrl: string | undefined, onRecovered?: (url?: string) => void) {
  if (onRecovered) {
    onRecovered(redirectUrl);
  } else if (redirectUrl) {
    location.assign(redirectUrl);
  } else {
    location.reload();
  }
}

/**
 * Standalone Data Repair mode shown when the workbench cannot start due to broken
 * `tables/*.csv` or `locales/*.messages` files.
 * Always loads live disk state through authenticated `GET /api/repair/state` and writes
 * conditionally with each draft's captured `expectedText` (`string | null`) through `POST /api/repair/save`.
 */
export function DataRepairView({ token, onLoadState, onSave, onRecovered }: DataRepairViewProps) {
  const authToken = useMemo(() => readAuthToken(token), [token]);
  const [model, setModel] = useState<RepairModel>(INITIAL_REPAIR_MODEL);
  const [mode, setMode] = useState<EditorMode>("raw");

  const loadState = useCallback(async () => {
    setModel((prev) => beginRepairLoading(prev));
    try {
      let data: DataRepairState;
      if (onLoadState) {
        data = await onLoadState();
      } else {
        const res = await fetch("/api/repair/state", {
          method: "GET",
          headers: authHeaders(authToken),
          cache: "no-store",
        });
        if (!res.ok) {
          throw new Error(`Failed to load repair state (${res.status}): ${await res.text()}`);
        }
        data = (await res.json()) as DataRepairState;
      }
      setModel((prev) => applyRefreshedRepairState(prev, data));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      setModel((prev) => applyRepairLoadError(prev, message));
    }
  }, [authToken, onLoadState]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const files = model.serverState?.files ?? [];
  const selectedFile = useMemo(
    () => files.find((f) => f.path === model.selectedPath) ?? files[0] ?? null,
    [files, model.selectedPath],
  );

  const selectedDraft = selectedFile ? model.drafts.get(selectedFile.path) : undefined;
  const currentText = selectedFile ? (selectedDraft?.text ?? selectedFile.text ?? "") : "";
  const isSelectedDirty = selectedDraft !== undefined;
  const isFrozen = model.phase.kind === "saving" || model.phase.kind === "recovered";

  const csvParsed = useMemo(() => {
    if (!selectedFile || selectedFile.kind !== "table") return null;
    return parseCsvPreview(currentText);
  }, [currentText, selectedFile]);

  const jsonCheckError = useMemo(() => {
    if (!selectedFile || selectedFile.kind !== "i18n") return null;
    try {
      const parsed: unknown = JSON.parse(currentText);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return "Top-level value must be a JSON object";
      }
      return null;
    } catch (error: unknown) {
      return error instanceof Error ? error.message : String(error);
    }
  }, [currentText, selectedFile]);

  const errorFileCount = useMemo(() => files.filter((f) => f.error !== undefined).length, [files]);

  const submitSave = async (overwriteLatestBaseline = false) => {
    if (isFrozen) return;
    const baseModel = overwriteLatestBaseline ? acceptLatestRepairBaselines(model) : model;
    const payloadFiles = buildRepairSavePayload(baseModel);
    if (payloadFiles.length === 0) return;

    setModel({ ...baseModel, phase: { kind: "saving" } });
    try {
      let response: DataRepairSaveResponse;
      if (onSave) {
        response = await onSave(payloadFiles);
      } else {
        const res = await fetch("/api/repair/save", {
          method: "POST",
          headers: authHeaders(authToken, true),
          body: JSON.stringify({ files: payloadFiles }),
        });
        const rawText = await res.text();
        let parsed: unknown;
        try {
          parsed = rawText === "" ? null : JSON.parse(rawText);
        } catch {
          parsed = null;
        }
        if (isStructuredSaveResponse(parsed)) {
          // Handles 200 ok, 409 conflict/busy/alreadyRecovered, AND 500 with `saved: true` + refreshed `state`.
          response = parsed;
        } else if (!res.ok) {
          throw new Error(`Save failed (${res.status}): ${rawText}`);
        } else {
          throw new Error(`Invalid save response (${res.status})`);
        }
      }

      setModel((prev) => applyRepairSaveResponse(prev, payloadFiles, response));
      if (
        response.recovered &&
        response.conflict !== true &&
        response.busy !== true &&
        response.alreadyRecovered !== true
      ) {
        handoffRecovered(response.redirectUrl, onRecovered);
      }
    } catch (error: unknown) {
      setModel((prev) => ({
        ...prev,
        phase: {
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        },
      }));
    }
  };

  const effectiveMode: EditorMode = selectedFile?.kind === "table" ? mode : "raw";

  return (
    <div {...stylex.props(styles.root)}>
      <header {...stylex.props(styles.header)}>
        <Icon name="problem" size={18} />
        <div {...stylex.props(styles.headerInfo)}>
          <div {...stylex.props(styles.headerTitleRow)}>
            <span {...stylex.props(styles.headerTitle)}>Data Repair Mode</span>
            {errorFileCount > 0 && (
              <Badge tone="error">
                {errorFileCount === 1 ? "1 invalid file" : `${errorFileCount} invalid files`}
              </Badge>
            )}
            {model.drafts.size > 0 && <Badge tone="muted">{model.drafts.size} unsaved</Badge>}
          </div>
          <span {...stylex.props(styles.reasonText)}>
            {model.serverState?.reason ??
              "Project data validation failed. Fix and save the files below to restore the editor workbench."}
          </span>
        </div>

        <Button
          look="quiet"
          icon="reset"
          disabled={
            model.phase.kind === "loading" || model.phase.kind === "alreadyRecovered" || isFrozen
          }
          onClick={() => void loadState()}
        >
          Re-check
        </Button>
        <Button
          look="primary"
          icon="save"
          disabled={
            model.phase.kind === "loading" ||
            isFrozen ||
            model.phase.kind === "conflict" ||
            model.phase.kind === "alreadyRecovered" ||
            files.length === 0
          }
          onClick={() => void submitSave(false)}
        >
          {model.phase.kind === "saving" ? "Saving & Validating…" : "Save & Restore Workbench"}
        </Button>
      </header>

      {model.phase.kind === "error" && (
        <div {...stylex.props(styles.statusError)} role="alert">
          <div {...stylex.props(styles.statusRow)}>
            <Icon name="problem" size={14} />
            <span>{model.phase.message}</span>
          </div>
        </div>
      )}

      {model.phase.kind === "alreadyRecovered" && (
        <div {...stylex.props(styles.statusConflict)} role="alert">
          <div {...stylex.props(styles.statusRow)}>
            <Icon name="problem" size={14} />
            <span>
              {model.drafts.size > 0
                ? `${model.phase.message}. ${model.drafts.size} unwritten local ${model.drafts.size === 1 ? "draft is" : "drafts are"} preserved below for copying before discarding to open the workbench.`
                : `${model.phase.message}. Click the button on the right to open the workbench.`}
            </span>
          </div>
          <div {...stylex.props(styles.statusActions)}>
            <Button
              look="primary"
              onClick={() => {
                const targetUrl =
                  model.phase.kind === "alreadyRecovered" ? model.phase.redirectUrl : undefined;
                setModel((prev) => ({
                  ...prev,
                  drafts: new Map(),
                  phase: {
                    kind: "recovered",
                    ...(targetUrl !== undefined ? { redirectUrl: targetUrl } : {}),
                  },
                }));
                handoffRecovered(targetUrl, onRecovered);
              }}
            >
              {model.drafts.size > 0 ? "Discard Local Drafts & Open Workbench" : "Open Workbench"}
            </Button>
          </div>
        </div>
      )}

      {model.phase.kind === "busy" && (
        <div {...stylex.props(styles.statusConflict)} role="alert">
          <div {...stylex.props(styles.statusRow)}>
            <Icon name="problem" size={14} />
            <span>{model.phase.message} (all drafts and baselines preserved)</span>
          </div>
          <Button look="plain" onClick={() => void submitSave(false)}>
            Retry Save
          </Button>
        </div>
      )}

      {model.phase.kind === "conflict" && (
        <div {...stylex.props(styles.statusConflict)} role="alert">
          <div {...stylex.props(styles.statusRow)}>
            <Icon name="problem" size={14} />
            <span>
              External files changed ({model.phase.files.join(", ")}); local drafts preserved:{" "}
              {model.phase.message}
            </span>
          </div>
          <div {...stylex.props(styles.statusActions)}>
            {selectedFile && model.phase.files.includes(selectedFile.path) && (
              <Button
                look="quiet"
                onClick={() => setModel((prev) => discardRepairDraft(prev, selectedFile.path))}
              >
                Keep Disk (Discard Current Draft)
              </Button>
            )}
            <Button look="primary" onClick={() => void submitSave(true)}>
              Overwrite Latest Disk
            </Button>
          </div>
        </div>
      )}

      {model.phase.kind === "recovered" && (
        <div {...stylex.props(styles.statusOk)}>
          <Icon name="check" size={14} />
          <span>Validation passed. Restoring editor workbench…</span>
        </div>
      )}

      <div {...stylex.props(styles.body)}>
        <aside {...stylex.props(styles.sidebar)}>
          <div {...stylex.props(styles.sideHead)}>
            <span>Managed Data Files</span>
            <span {...stylex.props(shared.number)}>{files.length}</span>
          </div>
          {files.length === 0 ? (
            <Empty>
              {model.phase.kind === "loading"
                ? "Loading file list…"
                : "No managed data files found"}
            </Empty>
          ) : (
            <div {...stylex.props(styles.fileList)}>
              {files.map((item) => {
                const isDirty = model.drafts.has(item.path);
                const isSelected = selectedFile?.path === item.path;
                return (
                  <RowButton
                    key={item.path}
                    selected={isSelected}
                    disabled={isFrozen}
                    title={item.error ? `${item.path}\n${item.error}` : item.path}
                    onPress={() => setModel((prev) => ({ ...prev, selectedPath: item.path }))}
                  >
                    {item.error !== undefined ? (
                      <span {...stylex.props(styles.dotError)} />
                    ) : isDirty ? (
                      <span {...stylex.props(styles.dotDirty)} />
                    ) : null}
                    <span {...stylex.props(shared.grow, shared.ellipsis)}>{item.path}</span>
                    {item.text === null && (
                      <span {...stylex.props(styles.missingTag)}>Missing</span>
                    )}
                    <span {...stylex.props(styles.kindTag)}>
                      {item.kind === "table" ? "Table" : "i18n"}
                    </span>
                  </RowButton>
                );
              })}
            </div>
          )}
        </aside>

        <main {...stylex.props(styles.main)}>
          {!selectedFile ? (
            <Empty>Select a data file on the left to repair</Empty>
          ) : (
            <>
              <div {...stylex.props(styles.fileBar)}>
                <Icon name={selectedFile.kind === "table" ? "grid" : "text"} />
                <span {...stylex.props(shared.grow, shared.ellipsis, styles.filePath)}>
                  {selectedFile.path}
                </span>
                {selectedFile.text === null && (
                  <span {...stylex.props(styles.missingTag)}>Missing on disk</span>
                )}
                {isSelectedDirty && (
                  <Button
                    look="quiet"
                    disabled={isFrozen}
                    onClick={() => setModel((prev) => discardRepairDraft(prev, selectedFile.path))}
                  >
                    Revert to Disk
                  </Button>
                )}
                {selectedFile.kind === "table" && (
                  <div {...stylex.props(styles.modeSwitch)} role="group" aria-label="Edit mode">
                    <Button
                      look="quiet"
                      disabled={isFrozen}
                      pressed={effectiveMode === "grid"}
                      onClick={() => setMode("grid")}
                    >
                      Table
                    </Button>
                    <Button
                      look="quiet"
                      disabled={isFrozen}
                      pressed={effectiveMode === "raw"}
                      onClick={() => setMode("raw")}
                    >
                      Source
                    </Button>
                  </div>
                )}
              </div>

              {(selectedFile.error !== undefined || jsonCheckError !== null) && (
                <div {...stylex.props(styles.fileErrorBox)} role="alert">
                  <Icon name="problem" size={14} />
                  <span>{jsonCheckError ?? selectedFile.error}</span>
                </div>
              )}

              <div {...stylex.props(styles.editorArea, isFrozen && styles.frozenArea)}>
                {effectiveMode === "grid" && selectedFile.kind === "table" ? (
                  csvParsed?.ok ? (
                    <div {...stylex.props(styles.gridWrap)}>
                      <table {...stylex.props(styles.gridTable)}>
                        <thead>
                          <tr>
                            <th {...stylex.props(styles.th)}>Line</th>
                            {csvParsed.grid.header.map((col, colIndex) => (
                              <th key={`${col}-${colIndex}`} {...stylex.props(styles.th)}>
                                {col || `Column ${colIndex + 1}`}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {csvParsed.grid.rows.map((row, rowIndex) => {
                            const lineNum = rowIndex + 2;
                            const isMismatch = csvParsed.grid.widthMismatchLines.includes(lineNum);
                            const colCount = Math.max(csvParsed.grid.header.length, row.length);
                            return (
                              <tr key={lineNum}>
                                <td
                                  {...stylex.props(
                                    styles.td,
                                    styles.tdLine,
                                    isMismatch && styles.tdMismatch,
                                  )}
                                  title={
                                    isMismatch ? "Column count does not match header" : undefined
                                  }
                                >
                                  {lineNum}
                                </td>
                                {Array.from({ length: colCount }, (_, colIndex) => (
                                  <td
                                    key={colIndex}
                                    {...stylex.props(styles.td, isMismatch && styles.tdMismatch)}
                                  >
                                    <input
                                      aria-label={`Row ${lineNum}, Column ${colIndex + 1}`}
                                      readOnly={isFrozen}
                                      disabled={isFrozen}
                                      value={row[colIndex] ?? ""}
                                      onChange={(event) => {
                                        const nextGrid = updateCsvPreviewCell(
                                          csvParsed.grid,
                                          rowIndex,
                                          colIndex,
                                          event.target.value,
                                        );
                                        setModel((prev) =>
                                          updateRepairDraft(
                                            prev,
                                            selectedFile.path,
                                            serializeCsvPreview(nextGrid),
                                          ),
                                        );
                                      }}
                                      {...stylex.props(styles.cellInput)}
                                    />
                                  </td>
                                ))}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div {...stylex.props(styles.parseFallback)}>
                      <span>
                        Invalid CSV syntax; cannot render table:{" "}
                        {csvParsed?.error ?? "Unknown error"}
                      </span>
                      <Button look="plain" onClick={() => setMode("raw")}>
                        Switch to Source
                      </Button>
                    </div>
                  )
                ) : (
                  <textarea
                    aria-label={`${selectedFile.path} source`}
                    spellCheck={false}
                    readOnly={isFrozen}
                    disabled={isFrozen}
                    value={currentText}
                    onChange={(event) =>
                      setModel((prev) =>
                        updateRepairDraft(prev, selectedFile.path, event.target.value),
                      )
                    }
                    {...stylex.props(styles.rawTextarea)}
                  />
                )}
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
