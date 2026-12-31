import * as stylex from "@stylexjs/stylex";
import {
  evaluateVoxel,
  readVoxel,
  selectVoxel,
  voxelColor,
  voxelBounds,
  voxelStamp,
  voxelStampMapping,
  type VoxelGrid,
} from "@takten/voxel";
import { Schema } from "effect";
import { useEffect, useRef, useState } from "react";
import { useEditor, useSession } from "../../client/api";
import { FieldLabel, FieldRow, Select } from "../../ui";
import { styles, words } from "./controls";
import { uniqueId } from "./model";
import { voxelRequest } from "./request";
import type { Brush } from "./tools";

const decode = Schema.decodeUnknownSync(
  Schema.Struct({ revision: Schema.String, modelDigest: Schema.String }),
);
export function Motif({
  file,
  revision,
  grid,
  brush,
  update,
  report,
}: {
  file: string;
  revision: string;
  grid: VoxelGrid;
  brush: Brush;
  update(patch: Partial<Brush>): void;
  report(error: unknown): void;
}) {
  const editor = useEditor();
  const data = useSession((state) => state.data);
  const choices = [...data.keys()]
    .filter((path) => path !== file && path.endsWith(".voxel"))
    .sort();
  const [pending, setPending] = useState("");
  const load = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      load.current?.abort();
    },
    [revision],
  );
  const { motif } = brush;
  const palette = grid.doc.palette;
  const swatches = Object.keys(palette);
  async function choose(path: string) {
    load.current?.abort();
    update({ stamp: undefined, motif: undefined });
    setPending(path);
    if (!path) return;
    const abort = new AbortController();
    load.current = abort;
    try {
      const source = evaluateVoxel(readVoxel(data.get(path), path));
      const bounds = voxelBounds(source.doc.size, source.cells);
      if (!bounds) throw new Error(words.empty);
      const stamp = voxelStamp(source, selectVoxel(source, {}), bounds.min, path);
      const result = decode(
        await voxelRequest(
          editor,
          "inspect",
          { file: path, topic: "summary", expectedRevision: revision },
          abort.signal,
        ),
      );
      if (abort.signal.aborted) return;
      if (result.revision !== revision) throw new Error(words.changed);
      update({
        stamp,
        motif: { file: path, digest: result.modelDigest, palette: source.doc.palette, mapping: {} },
      });
    } catch (error) {
      if (!abort.signal.aborted) report(error);
    } finally {
      if (!abort.signal.aborted) setPending("");
    }
  }
  if (!choices.length && !motif) return null;
  const mapping = motif && brush.stamp ? voxelStampMapping(grid.doc, brush.stamp, motif) : {};
  const taken = [...swatches, ...Object.values(mapping)];
  return (
    <>
      <FieldLabel>{words.motif}</FieldLabel>
      <Select
        label={words.motif}
        value={pending || motif?.file || ""}
        items={[
          { value: "", title: words.choose },
          ...choices.map((value) => ({ value, title: editor.assetPathOf(value) ?? value })),
        ]}
        onChange={(path) => void choose(path)}
      />
      {motif &&
        Object.entries(mapping).map(([id, target]) => {
          const append = Object.hasOwn(palette, id)
            ? target && !Object.hasOwn(palette, target)
              ? target
              : uniqueId(taken, "paint")
            : id;
          return (
            <FieldRow key={id}>
              <div {...stylex.props(styles.line)}>
                <span {...stylex.props(styles.swatch(voxelColor(motif.palette[id]!)))} />
                <FieldLabel>{id}</FieldLabel>
              </div>
              <Select
                label={id}
                value={target}
                items={[
                  { value: "", title: words.choose },
                  { value: append, title: "+ " + append },
                  ...swatches.map((value) => ({ value, title: value })),
                ]}
                onChange={(value) =>
                  update({ motif: { ...motif, mapping: { ...motif.mapping, [id]: value } } })
                }
              />
            </FieldRow>
          );
        })}
    </>
  );
}
