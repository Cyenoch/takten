import * as stylex from "@stylexjs/stylex";
import { isObject } from "@takten/scene";
import { useDebouncer } from "@tanstack/react-pacer";
import { useEffect, useRef, useState } from "react";

import {
  canPlace,
  issuePlace,
  openCodeLocation,
  placeFiles,
  PluginErrorBoundary,
  t,
  useEditor,
  useExtensions,
  useImageSize,
  useSession,
  UserError,
  type EditorService,
} from "../../client/api";
import { ownedActionLabel } from "../../client/messages/assets";
import { panelsUxText } from "../../client/messages/panelsUx";
import {
  Badge,
  Button,
  FileIcon,
  Icon,
  IconButton,
  RowButton,
  shared,
  TextArea,
  Tooltip,
} from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { AudioWaveformPreview } from "./audioPreview";
import { FontSpecimenPreview } from "./fontPreview";
import { bytesText, nameOf } from "./model";
import { bytesOf, usesOf, type FileUses, type OwnedFileText } from "./service";

const DUAL_PANE = "@container (min-width: 560px) and (max-width: 839.98px)";
const TRI_PANE = "@container (min-width: 840px)";

const styles = stylex.create({
  details: {
    flex: "0 1 auto",
    display: "flex",
    flexDirection: "column",
    minHeight: { default: 136, [TRI_PANE]: 0 },
    maxHeight: { default: "46%", [DUAL_PANE]: "none", [TRI_PANE]: "none" },
    height: { default: "auto", [DUAL_PANE]: "100%", [TRI_PANE]: "100%" },
    gridColumn: { [DUAL_PANE]: "2", [TRI_PANE]: "4" },
    gridRow: { [DUAL_PANE]: "3", [TRI_PANE]: "1" },
    overflow: "hidden",
    backgroundColor: color.rail,
  },
  detailsScroll: {
    flex: "1 1 auto",
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    overflow: "auto",
    padding: size.inset,
  },
  headerRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.m,
  },
  identity: {
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: 2,
  },
  picture: {
    alignSelf: "center",
    maxWidth: "100%",
    maxHeight: 108,
    objectFit: "contain",
    imageRendering: "pixelated",
    borderRadius: radius.control,
  },
  name: { fontWeight: font.strong, overflowWrap: "anywhere" },
  facts: { display: "flex", flexWrap: "wrap", gap: space.l, color: color.muted },
  actions: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.s },
  /** They go to the next line together. */
  always: { display: "flex", gap: space.s },
  head: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    paddingBlock: space.xs,
    marginTop: space.xs,
    backgroundColor: color.rail,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
    userSelect: "none",
  },
  place: { height: "auto", minHeight: size.row, paddingBlock: space.xs, textAlign: "start" },
  words: { minWidth: 0 },
  line: { display: "block", overflowWrap: "anywhere" },
  /** Chinese words stay whole. */
  part: { wordBreak: "keep-all" },
  code: { display: "flex", minWidth: 0 },
  codeRow: { display: "flex", alignItems: "center", gap: space.xs, minWidth: 0 },
  codeBtn: { flex: "1 1 0", minWidth: 0 },
  managedRow: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: space.m,
    minWidth: 0,
    color: color.muted,
  },
  managedLabel: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    minWidth: 0,
    maxWidth: "100%",
    cursor: "default",
  },
  managedLink: {
    fontSize: size.small,
  },
  warning: { color: color.warning },
  skinGrid: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    padding: space.s,
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.line,
    backgroundColor: color.field,
  },
  skinPart: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
    minWidth: 0,
  },
  skinThumb: {
    flexShrink: 0,
    width: 28,
    height: 28,
    objectFit: "contain",
    imageRendering: "pixelated",
    borderRadius: radius.sm,
  },
  skinPartText: {
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: 1,
  },
});

/** Answers of the service for one file, again when the documents change. */
function useAnswer<T>(ask: () => Promise<T>, keys: readonly unknown[]): T | undefined {
  const editor = useEditor();
  const [answer, setAnswer] = useState<{ keys: readonly unknown[]; value: T } | undefined>();
  const runId = useRef(0);
  // Every stroke of a brush changes the documents.
  const debouncer = useDebouncer(
    (id: number, currentKeys: readonly unknown[], run: () => Promise<T>) => {
      run().then(
        (value) => runId.current === id && setAnswer({ keys: currentKeys, value }),
        (error: unknown) => runId.current === id && editor.report(error),
      );
    },
    { wait: 150 },
  );
  useEffect(() => {
    const id = ++runId.current;
    debouncer.maybeExecute(id, keys, ask);
    return () => {
      runId.current++;
      debouncer.cancel();
    };
  }, keys);
  return answer && answer.keys[0] === keys[0] ? answer.value : undefined;
}

/** Leads to a place that names the file. */
export function goToUse(
  editor: EditorService,
  { file, entity, field }: FileUses["places"][number],
) {
  if (entity === undefined) {
    if (editor.canOpen(file)) editor.open(file);
    return;
  }
  const dot = field.indexOf(".");
  const focus = dot < 0 ? null : { component: field.slice(0, dot), field: field.slice(dot + 1) };
  editor.goTo(file, [entity], focus);
}

const openCode = (editor: EditorService, { file, line, column }: FileUses["lines"][number]) =>
  openCodeLocation(editor, { file, line, column });

const openExternalCode = (
  editor: EditorService,
  { file, line, column }: FileUses["lines"][number],
) => openCodeLocation(editor, { file, line, column }, { external: true });

/** The file, and below it where in the file. */
function Place({ text }: { readonly text: string }) {
  const [file, ...parts] = text.split(" · ");
  return (
    <span {...stylex.props(styles.words)}>
      <span {...stylex.props(styles.line)}>{file}</span>
      <span {...stylex.props(styles.line, styles.part, shared.muted, shared.small)}>
        {parts.join(" · ")}
      </span>
    </span>
  );
}

/** Two lines of a file have to look different, also where there is no room for its name. */
const CodeLine = ({ line: { file, line } }: { readonly line: FileUses["lines"][number] }) => (
  <span {...stylex.props(styles.code, shared.code)}>
    <span {...stylex.props(shared.ellipsis)}>{file}</span>
    <span>:{line}</span>
  </span>
);

export interface Renamed {
  readonly from: string;
  readonly lines: FileUses["lines"];
}

/** What is known about the selected file or folder, and what can be done with it. */
/** A project data kind can register file commands without shipping a dedicated inspector. */
function AssetCommands({ file }: { readonly file: string }) {
  const editor = useEditor();
  const catalog = useSession((state) => state.catalog);
  const source = catalog?.sources?.[file];
  const [selected, setSelected] = useState("");
  const [args, setArgs] = useState("{}");
  const [busy, setBusy] = useState(false);
  if (source?.kind !== "asset") return null;
  const commands = catalog.commands.filter(
    (command) =>
      source.commands?.includes(command.name) &&
      isObject(command.input.properties) &&
      Object.hasOwn(command.input.properties, "file"),
  );
  if (!commands.length) return null;
  const active = commands.find((command) => command.name === selected);
  const input = active?.input;
  const fields = Object.entries(isObject(input?.properties) ? input.properties : {})
    .filter(([name]) => name !== "file")
    .map(([name, schema]) => {
      const required = Array.isArray(input?.required) && input.required.includes(name);
      const type = isObject(schema) && typeof schema.type === "string" ? schema.type : null;
      return `${name}${required ? "" : "?"}${type ? `: ${type}` : ""}`;
    });
  const apply = async () => {
    if (!active || busy) return;
    setBusy(true);
    try {
      const input: unknown = JSON.parse(args);
      if (!isObject(input)) throw new UserError(t.assets.arguments);
      if (await editor.run(active.name, { ...input, file })) setSelected("");
    } catch (error) {
      editor.report(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details>
      <summary>{t.assets.commands}</summary>
      <div {...stylex.props(styles.actions)}>
        {commands.map((command) => (
          <Button
            key={command.name}
            disabled={busy}
            onClick={() => {
              setSelected(command.name);
              setArgs("{}");
            }}
          >
            {command.name}
          </Button>
        ))}
      </div>
      {active && (
        <>
          <div {...stylex.props(styles.line, shared.small)}>{active.description}</div>
          {fields.length > 0 && (
            <code {...stylex.props(styles.line, shared.small)}>{fields.join(", ")}</code>
          )}
          <TextArea key={active.name} label={t.assets.arguments} value={args} onCommit={setArgs} />
          <Button disabled={busy} onClick={() => void apply()}>
            {t.assets.runCommand}
          </Button>
        </>
      )}
    </details>
  );
}

export function Details({
  file,
  isFolder,
  owner,
  renamed,
  onRename,
  onDelete,
}: {
  readonly file: string;
  readonly isFolder: boolean;
  /** Why an import or config keeps it as it is. */
  readonly owner: OwnedFileText | undefined;
  /** Lines of code that still name it by its old name. */
  readonly renamed: Renamed | undefined;
  onRename(): void;
  onDelete(): void;
}) {
  const editor = useEditor();
  const documents = useSession((state) => state.documents);
  const data = useSession((state) => state.data);
  useExtensions((state) => state.documentInspectors);
  const kind = isFolder ? undefined : editor.kindOf(file);
  const customInspectors = editor.documentInspectorsFor?.(file, "asset", isFolder) ?? [];
  const path = editor.assetPathOf(file);
  const isPicture = kind?.isPicture === true && path !== null;
  const picture = useImageSize(isPicture ? path : "");
  const bytes = useAnswer(() => (isFolder ? Promise.resolve(null) : bytesOf(editor, file)), [file]);
  const uses = useAnswer(() => usesOf(editor, file, isFolder), [file, documents, data]);
  const isOwned = owner !== undefined;
  const inUse = uses?.places.length ?? 0;
  const isStartScene = file === editor.project.startScene;

  return (
    <section aria-label={nameOf(file)} {...stylex.props(styles.details)}>
      <div {...stylex.props(styles.detailsScroll)}>
        {isPicture && (
          <img
            alt=""
            src={editor.assetUrl(path)}
            {...stylex.props(styles.picture, shared.checker)}
          />
        )}
        <div {...stylex.props(styles.headerRow)}>
          <div {...stylex.props(styles.identity)}>
            <div {...stylex.props(styles.name)}>
              {nameOf(file)}
              {isStartScene && (
                <>
                  {" "}
                  <Badge>{panelsUxText.assets.startSceneBadge}</Badge>
                </>
              )}
            </div>
            <div {...stylex.props(styles.facts, shared.small, shared.number)}>
              <span>{isFolder ? t.assets.folder : (kind?.title ?? t.assets.otherKind)}</span>
              {picture && <span>{t.assets.pixels(picture.width, picture.height)}</span>}
              {typeof bytes === "number" && <span>{bytesText(bytes)}</span>}
            </div>
          </div>
          <span {...stylex.props(styles.always)}>
            <IconButton
              icon="edit"
              label={isOwned ? ownedActionLabel(t.assets.rename, owner.reason) : t.assets.rename}
              shortcut="F2"
              disabled={isOwned}
              onClick={onRename}
            />
            {!isFolder && (
              <IconButton
                icon="trash"
                label={
                  isOwned
                    ? ownedActionLabel(t.assets.delete, owner.reason)
                    : inUse > 0
                      ? t.assets.inUse(inUse)
                      : t.assets.delete
                }
                shortcut="Delete"
                disabled={isOwned}
                onClick={onDelete}
              />
            )}
          </span>
        </div>
        {owner && (
          <div {...stylex.props(styles.managedRow, shared.small)}>
            <Tooltip text={owner.reason}>
              <span {...stylex.props(styles.managedLabel)}>
                <Icon name="lock" size={12} />
                <span {...stylex.props(shared.ellipsis)}>{owner.label}</span>
              </span>
            </Tooltip>
            {owner.jumpFile !== undefined && (
              <Button
                look="link"
                style={styles.managedLink}
                onClick={() => openCodeLocation(editor, { file: owner.jumpFile! })}
              >
                {t.assets.openOwnerFile(nameOf(owner.jumpFile))}
              </Button>
            )}
          </div>
        )}
        {kind?.asset === "sound" && path !== null && (
          <AudioWaveformPreview url={editor.assetUrl(path)} />
        )}
        {kind?.asset === "font" && path !== null && !file.toLowerCase().endsWith(".fnt") && (
          <FontSpecimenPreview compact url={editor.assetUrl(path)} name={nameOf(file)} />
        )}
        {kind?.asset === "skinSet" &&
          (() => {
            const skinData = data.get(file) as
              | {
                  readonly parts?: Readonly<
                    Record<string, { readonly texture?: unknown; readonly skin?: unknown }>
                  >;
                }
              | undefined;
            const entries = skinData?.parts ? Object.entries(skinData.parts) : [];
            if (entries.length === 0) return null;
            return (
              <div data-skinset-preview="" {...stylex.props(styles.skinGrid)}>
                {entries.slice(0, 8).map(([partName, spec]) => {
                  const tex =
                    typeof spec?.texture === "string" && spec.texture !== "" ? spec.texture : null;
                  const skin =
                    typeof spec?.skin === "string" && spec.skin !== "" ? spec.skin : null;
                  return (
                    <div key={partName} {...stylex.props(styles.skinPart)}>
                      {tex ? (
                        <img
                          alt=""
                          src={editor.assetUrl(tex)}
                          {...stylex.props(styles.skinThumb, shared.checker)}
                        />
                      ) : (
                        <Icon name="skinnedMesh" size={16} />
                      )}
                      <div {...stylex.props(styles.skinPartText)}>
                        <span {...stylex.props(shared.ellipsis)}>{partName}</span>
                        <span {...stylex.props(shared.muted, shared.small, shared.ellipsis)}>
                          {tex ?? skin ?? "(empty)"}
                        </span>
                      </div>
                    </div>
                  );
                })}
                {entries.length > 8 && (
                  <span {...stylex.props(shared.muted, shared.small)}>
                    +{entries.length - 8} more parts
                  </span>
                )}
              </div>
            );
          })()}
        {!isFolder && !kind && !customInspectors.length && data.has(file) && (
          <AssetCommands key={file} file={file} />
        )}
        {!isFolder && (editor.canOpen(file) || canPlace(editor, [file])) && (
          <div {...stylex.props(styles.actions)}>
            {editor.canOpen(file) && (
              <Button onClick={() => editor.open(file)}>{t.assets.open}</Button>
            )}
            {canPlace(editor, [file]) && (
              <Button onClick={() => void placeFiles(editor, [file])}>{t.assets.place}</Button>
            )}
          </div>
        )}
        {customInspectors.map((inspector) => (
          <div key={inspector.id} data-document-inspector={inspector.id}>
            {inspector.title && <div {...stylex.props(styles.head)}>{inspector.title}</div>}
            <PluginErrorBoundary
              label={inspector.title ?? inspector.id}
              resetKey={`${inspector.id}\0${file}`}
            >
              <inspector.render file={file} isFolder={isFolder} kind={kind} mode="asset" />
            </PluginErrorBoundary>
          </div>
        ))}
        {renamed && renamed.lines.length > 0 && (
          <>
            <div {...stylex.props(styles.head, styles.warning)}>
              {t.assets.oldName(renamed.from)}
            </div>
            {renamed.lines.map((line) => (
              <div key={`${line.file}:${line.line}`} {...stylex.props(styles.codeRow)}>
                <RowButton
                  style={styles.codeBtn}
                  icon="link"
                  title={line.text}
                  label={`${line.file}:${line.line}`}
                  onPress={() => openCode(editor, line)}
                >
                  <CodeLine line={line} />
                </RowButton>
                <IconButton
                  small
                  icon="open"
                  label={panelsUxText.assets.openExternalCode}
                  onClick={() => openExternalCode(editor, line)}
                />
              </div>
            ))}
          </>
        )}
        {uses && (
          <>
            {(uses.places.length > 0 || uses.lines.length === 0) && (
              <div {...stylex.props(styles.head)}>
                {uses.places.length > 0 ? t.assets.uses : t.assets.unused}
              </div>
            )}
            {uses.places.map((use) => {
              const place = issuePlace(editor, { ...use, message: "" });
              return (
                <RowButton
                  style={styles.place}
                  key={use.file + use.path}
                  title={`${use.file}#${use.path}`}
                  label={place}
                  onPress={() => goToUse(editor, use)}
                >
                  <FileIcon
                    path={use.file}
                    fallbackIcon={editor.kindOf(use.file)?.icon}
                    size={14}
                  />
                  <Place text={place} />
                </RowButton>
              );
            })}
            {uses.lines.length > 0 && (
              <div {...stylex.props(styles.head)}>{t.assets.codeLines}</div>
            )}
            {uses.lines.map((line) => (
              <div key={`${line.file}:${line.line}`} {...stylex.props(styles.codeRow)}>
                <RowButton
                  style={styles.codeBtn}
                  icon="link"
                  title={line.text}
                  label={`${line.file}:${line.line}`}
                  onPress={() => openCode(editor, line)}
                >
                  <CodeLine line={line} />
                </RowButton>
                <IconButton
                  small
                  icon="open"
                  label={panelsUxText.assets.openExternalCode}
                  onClick={() => openExternalCode(editor, line)}
                />
              </div>
            ))}
          </>
        )}
      </div>
    </section>
  );
}
