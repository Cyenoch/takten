import type { CommandCall } from "@takten/commands";
import type { PathDef } from "@takten/path";
import { removePoint, setHandle } from "@takten/path/edit";
import { DocumentError, own } from "@takten/scene";
import * as stylex from "@stylexjs/stylex";

import {
  assetNames,
  FieldPair,
  t,
  useDocument,
  useEditor,
  useSession,
  type EditorService,
  type FieldBinding,
  type Viewport,
} from "../../client/api";
import {
  Button,
  FieldLabel,
  FieldList,
  FieldRow,
  IconButton,
  NumberField,
  TextInput,
  useDraft,
} from "../../ui";
import { color, size, space } from "../../ui/tokens.stylex";
import {
  asDataRoot,
  bakedCurve,
  freeCopyFile,
  isPathDef,
  markerAt,
  setPointMarker,
  splitSegmentAt,
  togglePointCurve,
} from "./model";

const COORD_TYPE = {
  kind: "number",
  default: 0,
  min: -1e6,
  max: 1e6,
  step: 1,
} as const;

const styles = stylex.create({
  tag: {
    display: "grid",
    gap: size.field,
    width: 268,
  },
  shared: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.m,
    paddingTop: space.xs,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
    color: color.muted,
    fontSize: size.small,
  },
  copyButton: {
    paddingInline: space.m,
    fontSize: size.small,
  },
});

/** Counts how many entities across scenes (and the open prefab, if any) reference `assetPath`. */
export function countPathUsers(editor: EditorService, assetPath: string): number {
  const { documents } = editor.connection.state;
  const openFile = editor.ui.state.file;
  const files = new Set<string>();
  for (const file of documents.keys()) {
    if (file.endsWith(".scene")) files.add(file);
  }
  if (openFile && documents.has(openFile)) files.add(openFile);
  let count = 0;
  for (const file of files) {
    try {
      const resolved = editor.sourceDocument(file);
      for (const entity of resolved.entities.values()) {
        const follow = own(entity.components, "PathFollow");
        if (follow?.["path"] === assetPath) count++;
      }
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
    }
  }
  return count;
}

function readEntityPath(
  editor: EditorService,
  entityId: string,
): {
  readonly openFile: string;
  readonly assetPath: string;
  readonly file: string;
  readonly path: PathDef;
} | null {
  const open = editor.document;
  if (open.kind !== "ok" || open.live) return null;
  const follow = own(open.resolved.entities.get(entityId)?.components ?? {}, "PathFollow");
  const assetPath = typeof follow?.["path"] === "string" ? follow["path"] : "";
  if (assetPath === "") return null;
  const file = editor.assetFileOf(assetPath);
  const raw = editor.connection.state.data.get(file);
  if (!isPathDef(raw)) return null;
  return { openFile: open.file, assetPath, file, path: raw };
}

function SharedFooter({
  entityId,
  openFile,
  assetPath,
  file,
  path,
}: {
  readonly entityId: string;
  readonly openFile: string;
  readonly assetPath: string;
  readonly file: string;
  readonly path: PathDef;
}) {
  const editor = useEditor();
  useSession((state) => state.documents);
  const users = countPathUsers(editor, assetPath);
  if (users <= 1) return null;

  const copyForThis = () => {
    const { documents, data } = editor.connection.state;
    const names = assetNames(editor);
    const nextFile = freeCopyFile(
      file,
      (candidate) =>
        documents.has(candidate) ||
        data.has(candidate) ||
        names.has(editor.assetPathOf(candidate) ?? ""),
    );
    const nextAsset = editor.assetPathOf(nextFile);
    if (nextAsset === null) return;
    const commands: readonly CommandCall[] = [
      {
        name: "document.write",
        input: { file: nextFile, document: asDataRoot(structuredClone(path)) },
      },
      {
        name: "component.set",
        input: {
          file: openFile,
          entity: entityId,
          component: "PathFollow",
          fields: { path: nextAsset },
        },
      },
    ];
    void editor.runAll("paths.copy", commands);
  };

  return (
    <div {...stylex.props(styles.shared)}>
      <span>{t.paths.usedBy(users)}</span>
      <Button look="quiet" style={styles.copyButton} onClick={copyForThis}>
        {t.paths.copyForThis}
      </Button>
    </div>
  );
}

function dataNumberBinding(
  editor: EditorService,
  label: string,
  value: number,
  commandsFor: (next: number) => readonly CommandCall[],
  dragLabel: string,
): FieldBinding {
  return {
    label,
    value,
    readOnly: false,
    set: (next) => void editor.runAll(dragLabel, commandsFor(Number(next))),
    drag: () => {
      const drag = editor.connection.drag(dragLabel);
      return {
        update: (next) => drag.update(commandsFor(Number(next))),
        commit: () => void editor.commit(drag),
        bail: () => void editor.attempt(drag.bail()),
      };
    },
  };
}

/** Tag shown beside a path point: coordinates, stop steps, marker name, point actions, and shared-path copy. */
export function pointTagFor(viewport: Viewport, entityId: string, index: number) {
  return function PointTag() {
    const editor = useEditor();
    useDocument();
    useSession((state) => state.data);
    const current = readEntityPath(editor, entityId);
    const point = current?.path.points[index];
    const marker = current && point ? markerAt(current.path, index) : undefined;
    const commitName = (text: string) => {
      if (!current || !point) return;
      const next = setPointMarker(current.path, index, { name: text });
      void editor.run("document.write", { file: current.file, document: asDataRoot(next) });
    };
    const nameDraft = useDraft(marker?.name ?? "", commitName);

    if (!current || !point) return null;
    const { openFile, assetPath, file, path } = current;
    const label = t.paths.point(index + 1);
    const setCoord =
      (axis: "x" | "y") =>
      (next: number): readonly CommandCall[] => [
        { name: "data.set", input: { file, path: ["points", String(index), axis], value: next } },
      ];
    const hasCurve = Boolean(point.in || point.out);
    const hasNextSegment = index < path.points.length - 1 || Boolean(path.closed);
    const waitValue = marker?.wait ?? 0;

    const writeWait = (nextWait: number): readonly CommandCall[] => [
      {
        name: "document.write",
        input: { file, document: asDataRoot(setPointMarker(path, index, { wait: nextWait })) },
      },
    ];

    const insertAfter = () => {
      const curve = bakedCurve(path);
      const dStart = curve.points[index] as number;
      const dEnd =
        index + 1 < path.points.length ? (curve.points[index + 1] as number) : curve.length;
      const { path: split } = splitSegmentAt(path, (dStart + dEnd) / 2);
      void editor.run("document.write", { file, document: asDataRoot(split) });
    };

    const toggleCurve = () => {
      const next = togglePointCurve(path, index);
      void editor.run("document.write", { file, document: asDataRoot(next) });
    };

    const removeThis = () => {
      viewport.showValues(null);
      void editor.run("document.write", { file, document: asDataRoot(removePoint(path, index)) });
    };

    return (
      <div {...stylex.props(styles.tag)}>
        <FieldList>
          <FieldRow
            tools={
              <>
                {hasNextSegment && (
                  <IconButton small icon="plus" label={t.paths.insertAfter} onClick={insertAfter} />
                )}
                <IconButton
                  small
                  icon={hasCurve ? "line" : "path"}
                  label={hasCurve ? t.paths.makeCorner : t.paths.makeCurve}
                  onClick={toggleCurve}
                />
                {path.points.length > 2 && (
                  <IconButton
                    small
                    icon="close"
                    label={t.viewport.removePoint}
                    onClick={removeThis}
                  />
                )}
              </>
            }
          >
            <FieldPair
              field={{ label, unit: "px" }}
              axes={["X", "Y"]}
              parts={[
                {
                  type: COORD_TYPE,
                  field: dataNumberBinding(
                    editor,
                    `${label} X`,
                    point.x,
                    setCoord("x"),
                    "paths.movePoint",
                  ),
                },
                {
                  type: COORD_TYPE,
                  field: dataNumberBinding(
                    editor,
                    `${label} Y`,
                    point.y,
                    setCoord("y"),
                    "paths.movePoint",
                  ),
                },
              ]}
            />
          </FieldRow>
          <FieldRow>
            <NumberField
              label={t.paths.wait}
              unit={t.paths.steps}
              value={waitValue}
              min={0}
              max={0xffffffff}
              step={1}
              integer
              onChange={(next) => void editor.runAll("paths.marker", writeWait(next))}
              onDrag={() => {
                const drag = editor.connection.drag("paths.marker");
                return {
                  update: (next) => drag.update(writeWait(next)),
                  commit: () => void editor.commit(drag),
                  bail: () => void editor.attempt(drag.bail()),
                };
              }}
            />
          </FieldRow>
          <FieldRow>
            <FieldLabel>{t.paths.markerName}</FieldLabel>
            <TextInput
              {...nameDraft.input}
              label={t.paths.markerName}
              placeholder={t.paths.noName}
            />
          </FieldRow>
        </FieldList>
        <SharedFooter
          entityId={entityId}
          openFile={openFile}
          assetPath={assetPath}
          file={file}
          path={path}
        />
      </div>
    );
  };
}

/** Tag shown beside a curve Bezier handle (`in` or `out`). */
export function curveHandleTagFor(
  viewport: Viewport,
  entityId: string,
  index: number,
  side: "in" | "out",
) {
  return function CurveHandleTag() {
    const editor = useEditor();
    useDocument();
    useSession((state) => state.data);
    const current = readEntityPath(editor, entityId);
    const point = current?.path.points[index];
    if (!current || !point) return null;
    const { openFile, assetPath, file, path } = current;
    const handle = point[side];
    const x = handle?.x ?? 0;
    const y = handle?.y ?? 0;
    const label = side === "in" ? t.paths.handleIn : t.paths.handleOut;

    const writeHandle =
      (axis: "x" | "y") =>
      (next: number): readonly CommandCall[] => {
        const nextHandle = axis === "x" ? { x: next, y } : { x, y: next };
        const value = Math.hypot(nextHandle.x, nextHandle.y) < 1e-3 ? undefined : nextHandle;
        return [
          {
            name: "document.write",
            input: { file, document: asDataRoot(setHandle(path, index, side, value, false)) },
          },
        ];
      };

    const removeThis = () => {
      viewport.showValues(null);
      void editor.run("document.write", {
        file,
        document: asDataRoot(setHandle(path, index, side, undefined, false)),
      });
    };

    return (
      <div {...stylex.props(styles.tag)}>
        <FieldList>
          <FieldRow
            tools={
              handle && (
                <IconButton small icon="close" label={t.paths.removeHandle} onClick={removeThis} />
              )
            }
          >
            <FieldPair
              field={{ label, unit: "px" }}
              axes={["X", "Y"]}
              parts={[
                {
                  type: COORD_TYPE,
                  field: dataNumberBinding(
                    editor,
                    `${label} X`,
                    x,
                    writeHandle("x"),
                    "paths.setHandle",
                  ),
                },
                {
                  type: COORD_TYPE,
                  field: dataNumberBinding(
                    editor,
                    `${label} Y`,
                    y,
                    writeHandle("y"),
                    "paths.setHandle",
                  ),
                },
              ]}
            />
          </FieldRow>
        </FieldList>
        <SharedFooter
          entityId={entityId}
          openFile={openFile}
          assetPath={assetPath}
          file={file}
          path={path}
        />
      </div>
    );
  };
}
