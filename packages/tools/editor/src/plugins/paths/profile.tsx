import * as stylex from "@stylexjs/stylex";
import { AREA_BLOCKED, AREA_GROUND, MAX_AREAS } from "@takten/navigation";
import type { PathDef, TerrainProfile } from "@takten/path";
import type { CommandCall } from "@takten/commands";

import {
  t,
  useEditor,
  useDocument,
  useSession,
  type FieldControlProps,
  type DocumentInspectorProps,
} from "../../client/api";
import {
  Checkbox,
  FieldLabel,
  FieldList,
  FieldRow,
  IconButton,
  NumberField,
  Popover,
  Select,
} from "../../ui";
import { space } from "../../ui/tokens.stylex";
import { asDataRoot, entityPath, isPathDef, terrainPath } from "./model";
import { SharedFooter } from "./tag";

const styles = stylex.create({
  popup: { width: 288, maxWidth: "calc(100vw - 16px)", padding: space.l },
  content: { display: "grid", gap: space.m, minWidth: 0 },
});

type NumberKey = "baseY" | "width" | "endWidth" | "repeat" | "area";
type ProfileField = NumberKey | "cap" | "joint" | "solid";
const words = t.paths;
const kinds = ["hill", "road", "bank"] as const;
const joints = ["miter", "round", "bevel"] as const;
const caps = ["butt", "round", "square"] as const;

function Profile({ file, path }: { readonly file: string; readonly path: PathDef }) {
  const editor = useEditor();
  const profile = path.terrain;
  const area = profile?.area ?? (profile?.kind === "road" ? AREA_GROUND : AREA_BLOCKED);
  const changeKind = (kind: TerrainProfile["kind"] | "plain") => {
    if (kind === "plain") return;
    const next = terrainPath(path, kind);
    void editor.runAll("paths.terrain", [
      { name: "document.write", input: { file, document: asDataRoot(next) } },
    ]);
  };
  const changes = (
    field: ProfileField,
    value: string | number | boolean,
  ): readonly CommandCall[] => [
    { name: "data.set", input: { file, path: ["terrain", field], value } },
  ];
  const set = (field: ProfileField, value: string | number | boolean) =>
    void editor.runAll("paths.terrain", changes(field, value));
  function number(field: NumberKey, value: number) {
    const nav = field === "area";
    return (
      <FieldRow>
        <NumberField
          label={words[field]}
          value={value}
          {...(nav
            ? { hint: words.areaHint, integer: true }
            : { unit: "px", unitPlacement: "input" as const })}
          min={field === "baseY" ? -1e6 : 0}
          max={nav ? MAX_AREAS - 1 : 1e6}
          step={1}
          onChange={(next) => set(field, next)}
          onDrag={() => {
            const drag = editor.drag("paths.terrain");
            return {
              update: (next) => drag.update(changes(field, next)),
              commit: () => void editor.commit(drag),
              bail: () => void editor.attempt(drag.bail()),
            };
          }}
        />
      </FieldRow>
    );
  }
  return (
    <FieldList>
      <FieldRow>
        <FieldLabel>{words.kind}</FieldLabel>
        <Select<TerrainProfile["kind"] | "plain">
          label={words.kind}
          value={profile?.kind ?? "plain"}
          items={[
            ...(!profile ? [{ value: "plain" as const, title: words.plain, disabled: true }] : []),
            ...kinds.map((value) => ({
              value,
              title: words[value],
              disabled: value === "bank" && path.points.length < 3,
            })),
          ]}
          onChange={changeKind}
        />
      </FieldRow>
      {profile && (
        <>
          {number("width", profile.width)}
          {profile.kind === "road" && number("endWidth", profile.endWidth ?? profile.width)}
          {profile.kind === "hill" && number("baseY", profile.baseY)}
          {number("repeat", profile.repeat ?? 32)}
          <FieldRow>
            <FieldLabel>{words.joint}</FieldLabel>
            <Select
              label={words.joint}
              value={profile.joint ?? "miter"}
              items={joints.map((value) => ({ value, title: words[value] }))}
              onChange={(next) => set("joint", next)}
            />
          </FieldRow>
          {profile.kind !== "bank" && (
            <FieldRow>
              <FieldLabel>{words.cap}</FieldLabel>
              <Select
                label={words.cap}
                value={profile.cap ?? "butt"}
                items={caps.map((value) => ({ value, title: words[value] }))}
                onChange={(next) => set("cap", next)}
              />
            </FieldRow>
          )}
          {number("area", area)}
          <FieldRow>
            <FieldLabel>{words.solid}</FieldLabel>
            <Checkbox
              label={words.solid}
              checked={profile.solid ?? area === AREA_BLOCKED}
              onChange={(next) => set("solid", next)}
            />
          </FieldRow>
        </>
      )}
    </FieldList>
  );
}

export function TerrainControl({ entities }: FieldControlProps) {
  const editor = useEditor();
  useDocument();
  useSession((state) => state.data);
  const [id] = entities;
  if (!id || entities.length !== 1) return null;
  const current = entityPath(editor, id, "PathTerrain2D");
  if (!current?.path || !current.file) return null;
  const { path, file } = current;
  return (
    <Popover
      align="center"
      label={words.profile}
      style={styles.popup}
      trigger={<IconButton small icon="path" label={words.profile} />}
    >
      {() => (
        <div {...stylex.props(styles.content)}>
          <Profile path={path} file={file} />
          <SharedFooter {...current} file={file} path={path} />
        </div>
      )}
    </Popover>
  );
}

export function PathInspector({ file }: DocumentInspectorProps) {
  const path = useSession((state) => state.data.get(file));
  if (!isPathDef(path)) return null;
  return <Profile file={file} path={path} />;
}
