import { findDataKind, type DataKind, type DataSet } from "@takten/commands";
import type { Rect } from "@takten/math";
import type { GeneratedMapDef } from "@takten/tilemap";
import type { tilemapKindWithGenerators } from "@takten/tilemap/authoring";
import type { GeneratedMapPreview } from "@takten/tilemap/editing";
import * as stylex from "@stylexjs/stylex";
import { useState } from "react";

import { t, useEditor, useSession } from "../../client/api";
import { Button } from "../../ui";
import { color, size, space } from "../../ui/tokens.stylex";
import { MapPicture } from "../wfc/mapPicture";
import { tilesetOf } from "./model";
import { RegionFields } from "./regionFields";

const words = t.tilemap;
const styles = stylex.create({
  panel: {
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    padding: size.inset,
    overflow: "auto",
    flexGrow: 1,
    minWidth: 0,
    overflowWrap: "anywhere",
  },
  row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.m },
  detail: { color: color.muted, userSelect: "text" },
  layer: { display: "grid", gap: space.s, maxWidth: 240 },
});

function hasPreview(kind: DataKind): kind is ReturnType<typeof tilemapKindWithGenerators> {
  return "previewGeneratedMap" in kind && typeof kind.previewGeneratedMap === "function";
}

export function GeneratedMapPanel({
  file,
  map,
}: {
  readonly file: string;
  readonly map: GeneratedMapDef;
}) {
  const editor = useEditor();
  const data = useSession((s) => s.data);
  const [crop, setCrop] = useState<Rect>({ x: -16, y: -8, width: 32, height: 16 });
  const [reviewed, setReviewed] = useState<{ data: DataSet; preview: GeneratedMapPreview } | null>(
    null,
  );
  const preview = reviewed?.data === data ? reviewed.preview : null;
  const kind = findDataKind(editor.project.dataKinds, file);
  const canConvert = kind && hasPreview(kind) && editor.hasCommand("tilemap.convert");

  function review() {
    if (!canConvert) return;
    try {
      const assetsDir = editor.project.assetsFolder.replace(/\/$/, "");
      const preview = kind.previewGeneratedMap(
        { data, assetsDir, registry: editor.registry },
        file,
        crop,
      );
      setReviewed({ data, preview });
    } catch (error) {
      editor.report(error);
    }
  }

  return (
    <div {...stylex.props(styles.panel)}>
      <div {...stylex.props(styles.row)}>
        <strong>
          {map.generator}
          {preview && ` v${preview.version}`}
        </strong>
        <span>
          {t.wfc.seed} {map.seed}
        </span>
        <span {...stylex.props(styles.detail)}>{JSON.stringify(map.options)}</span>
        {preview && (
          <span {...stylex.props(styles.detail)}>
            {words.dependencies} {preview.dependency}
          </span>
        )}
      </div>
      {canConvert ? (
        <div {...stylex.props(styles.row)} role="group" aria-label={t.wfc.region}>
          <span>{t.wfc.region}</span>
          <RegionFields
            region={crop}
            set={(change) => {
              setCrop((current) => ({ ...current, ...change }));
              setReviewed(null);
            }}
          />
          {preview ? (
            <Button
              look="primary"
              onClick={() =>
                editor.run("tilemap.convert", {
                  file,
                  crop,
                  review: preview.review,
                  confirmFinite: true,
                })
              }
            >
              {words.convertCrop}
            </Button>
          ) : (
            <Button onClick={review}>{words.previewCrop}</Button>
          )}
        </div>
      ) : (
        <span>{words.generated}</span>
      )}
      {preview && (
        <>
          <span>{words.finiteScope(file, preview.map.layers.length)}</span>
          <div {...stylex.props(styles.row)}>
            {preview.map.layers.map((layer) => {
              const set = tilesetOf(editor, editor.assetFileOf(layer.tileset));
              return (
                <div key={layer.name} {...stylex.props(styles.layer)}>
                  <span>
                    {layer.name} · {layer.tileset}
                  </span>
                  {set && (
                    <MapPicture
                      tileset={set}
                      box={crop}
                      cellAt={layer.get}
                      width={240}
                      height={120}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
