import { applyDocumentOps } from "@takten/commands";
import type { LevelPlan } from "@takten/tilemap/authoring";
import { DocumentError, entitiesOf, resolveDocument, type LevelRegion } from "@takten/scene";
import type { EditPreview } from "@takten/session";
import * as stylex from "@stylexjs/stylex";
import { useState } from "react";
import { t, useDocument, useEditor, useSession } from "../../client/api";
import { Button, CheckboxRow, Empty, Select, shared } from "../../ui";
import { space, size } from "../../ui/tokens.stylex";
import { matchesPlacement, placementVariants, type PlacementSource } from "./model";
const w = t.tilemap;
const styles = stylex.create({
  panel: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    padding: size.inset,
    gap: space.m,
    minWidth: 0,
  },
  row: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.m },
  choice: { minWidth: 110, maxWidth: 240 },
  list: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 260px), 1fr))",
    overflow: "auto",
    alignContent: "start",
    gap: space.m,
    padding: space.s,
    overflowWrap: "anywhere",
  },
});

export function LevelObjectsPanel() {
  const editor = useEditor();
  const open = useDocument();
  const documents = useSession((s) => s.documents);
  const data = useSession((s) => s.data);
  const [source, setSource] = useState("");
  const [kind, setKind] = useState("");
  const [variant, setVariant] = useState("");
  const [selected, select] = useState<string[]>([]);
  const [stage, setStage] = useState<
    | { kind: "edit" }
    | { kind: "preview" }
    | { kind: "ready"; source: PlacementSource; report: EditPreview }
  >({ kind: "edit" });
  if (open.kind !== "ok" || open.live) return <Empty>{w.noScene}</Empty>;
  const format = editor.project.dataKinds.find((k) => k.suffix === ".objects.json");
  const plan = format && "levelPlan" in format ? (format.levelPlan as LevelPlan) : undefined;
  if (!plan || plan.file !== open.file) return <Empty>{w.noBindings}</Empty>;
  const sources = Object.entries(plan.sources);
  const paths = sources.map(([, path]) => path).sort();
  const path = paths.includes(source) ? source : paths[0];
  if (!path || !data.has(path)) return <Empty>{w.noObjects}</Empty>;
  const level = data.get(path) as unknown as LevelRegion;
  const region = sources.find(([, file]) => file === path)![0];
  const types = [
    ...new Set(level.objects.map((o) => o.type).filter((type) => Object.hasOwn(plan.rules, type))),
  ].sort();
  const type = types.includes(kind) ? kind : types[0];
  const objects = level.objects.filter((o) => o.type === type);
  const ids = objects.map((o) => region + "-" + o.id);
  const rule = type ? plan.rules[type] : undefined;
  let prefabs: string[];
  try {
    prefabs = rule ? placementVariants(documents, rule.prefab) : [];
  } catch (error) {
    if (!(error instanceof DocumentError)) throw error;
    return <Empty>{error.message}</Empty>;
  }
  const current = entitiesOf(open.source);
  const existing = ids.map((id) => current[id]?.prefab).find((p) => typeof p === "string");
  const prefab = prefabs.includes(variant) ? variant : (existing ?? rule?.prefab);
  const replace = selected.filter((id) => current[id]?.prefab && current[id]?.prefab !== prefab);
  const call = {
    name: "tilemap.placeObjects",
    input: {
      ...plan,
      rules: type && prefab ? { ...plan.rules, [type]: { ...rule, prefab } } : plan.rules,
      selection: selected,
      replace,
    },
  };
  const snapshot = { key: JSON.stringify(call), documents, data };
  const report =
    stage.kind === "ready" && matchesPlacement(stage.source, snapshot) ? stage.report : null;
  const links: string[] = [];
  if (report) {
    const proposed = resolveDocument(
      applyDocumentOps(documents, report.ops),
      editor.registry,
      open.file,
    );
    const affected = new Set(selected.map((id) => proposed.instances.get(id)));
    for (const [id, entity] of proposed.entities) {
      for (const [component, values] of Object.entries(entity.components)) {
        for (const [field, dest] of Object.entries(values)) {
          if (typeof dest !== "string" || (!affected.has(id) && !affected.has(dest))) continue;
          if (editor.registry.get(component)?.fields.get(field)?.kind !== "entity") continue;
          const before = open.resolved.entities.get(id)?.components[component]?.[field];
          links.push(
            id +
              " · " +
              component +
              "." +
              field +
              " → " +
              (before && before !== dest ? before + " → " : "") +
              dest,
          );
        }
      }
    }
  }
  const items = (values: string[]) => values.map((value) => ({ title: value, value }));
  const reset = () => {
    select([]);
    setVariant("");
    setStage({ kind: "edit" });
  };
  const preview = async () => {
    setStage({ kind: "preview" });
    try {
      const report = await editor.connection.request({
        type: "preview",
        label: call.name,
        commands: [call],
      });
      setStage({ kind: "ready", source: snapshot, report });
    } catch (error) {
      setStage({ kind: "edit" });
      editor.report(error);
    }
  };
  return (
    <div {...stylex.props(styles.panel)}>
      <div {...stylex.props(styles.row)}>
        <Select
          label={w.objectSource}
          value={path}
          items={items(paths)}
          style={styles.choice}
          onChange={(next) => {
            reset();
            setKind("");
            setSource(next);
          }}
        />
        {type && (
          <Select
            label={w.objectType}
            value={type}
            items={items(types)}
            style={styles.choice}
            onChange={(next) => {
              reset();
              setKind(next);
            }}
          />
        )}
        {prefab && (
          <Select
            label={w.prefab}
            value={prefab}
            items={items(prefabs)}
            style={styles.choice}
            onChange={setVariant}
          />
        )}
        {ids.length > 1 && (
          <CheckboxRow
            label={w.allObjects}
            checked={selected.length === ids.length ? true : selected.length ? undefined : false}
            onChange={(all) => select(all ? ids : [])}
          />
        )}
        {report?.changed ? (
          <Button
            look="primary"
            onClick={async () => {
              if (await editor.sendAll(call.name, [call], report.revision)) reset();
              else setStage({ kind: "edit" });
            }}
          >
            {w.applyObjects}
          </Button>
        ) : (
          <Button
            onClick={preview}
            disabled={!selected.length || !prefab || stage.kind === "preview"}
          >
            {w.previewObjects}
          </Button>
        )}
        {report && (
          <span {...stylex.props(shared.muted)}>
            {report.changed ? report.affectedFiles.join(", ") : w.noChanges}
          </span>
        )}
      </div>
      {links.length > 0 && (
        <div {...stylex.props(styles.row)}>
          {links.map((link) => (
            <span key={link}>{link}</span>
          ))}
        </div>
      )}
      {!prefab ? (
        <Empty>{w.noPrefabs}</Empty>
      ) : !type ? (
        <Empty>{w.noObjects}</Empty>
      ) : (
        <div {...stylex.props(styles.list)}>
          {objects.map((object, i) => {
            const id = ids[i]!;
            const before = current[id]?.prefab;
            const label =
              id +
              " · " +
              (before ?? level.x + object.x + ", " + (level.y + object.y)) +
              (report && selected.includes(id) && before !== prefab ? " → " + prefab : "");
            return (
              <CheckboxRow
                key={id}
                name={id}
                label={label}
                checked={selected.includes(id)}
                onChange={(checked) =>
                  select(checked ? [...selected, id] : selected.filter((item) => item !== id))
                }
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
