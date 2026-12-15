import type { Rect } from "@takten/math";
import { copyPattern, EMPTY } from "@takten/tilemap";
import * as stylex from "@stylexjs/stylex";
import { useForm } from "@tanstack/react-form";
import { Schema } from "effect";
import { useCallback, useMemo } from "react";

import { t, useEditor, useStore, type EditorService } from "../../client/api";
import { Button, FormError, isComposing, issueText, TextInput } from "../../ui";
import { color, space } from "../../ui/tokens.stylex";
import type { LayerTarget } from "../tilemap/model";
import type { Generator, SampleDraft } from "./generator";
import { MapPicture } from "./mapPicture";
import { RULES_SUFFIX, titleOf } from "./model";
import {
  addSamplesWith,
  canLearn,
  createRules,
  submitSampleWrite,
  wfcCapabilities,
  writeRules,
} from "./sampleModel";
import { symmetriesOf } from "./symmetry";

export { canLearn, submitSampleWrite, writeRules };

const words = t.wfc;

const styles = stylex.create({
  form: { display: "flex", alignItems: "flex-start", gap: space.xl },
  fields: { display: "flex", flexDirection: "column", gap: space.l, minWidth: 0 },
  buttons: { display: "flex", flexWrap: "wrap", gap: space.m },
  name: { width: 150 },
  problem: { margin: 0, color: color.warning },
});

/** Cells along a side of the squares that are learned, as the file format has it. */
const SQUARE = 3;
const LARGEST = 256;

/** Why the region cannot be a sample. */
function problemOf({ layer, tileset }: LayerTarget, region: Rect): string | null {
  const { width, height } = region;
  if (Math.min(width, height) < SQUARE || Math.max(width, height) > LARGEST) {
    return words.sampleSize(SQUARE, LARGEST);
  }
  const { cells } = copyPattern(layer, tileset.grid, region);
  return Array.from(cells).every((cell) => cell === EMPTY) ? words.sampleEmpty : null;
}

/** Also learns from these parts of the map. Null if the service refused it. */
export const addSamples = (
  editor: EditorService,
  target: LayerTarget,
  regions: readonly Rect[],
  path: string,
): Promise<string | null> => addSamplesWith(editor, target, regions, path, symmetriesOf);

/** The region as a sample: what is in it, and which rules it is for. */
export function SampleForm({
  generator,
  draft,
  target,
}: {
  readonly generator: Generator;
  readonly draft: SampleDraft;
  readonly target: LayerTarget;
}) {
  const editor = useEditor();
  const { region, targetRules: path } = draft;
  const pending = useStore(generator.pendingWrites.state, (state) => state.keys);
  const destinationOf = (name: string) => editor.assetFileOf(`${name.trim()}${RULES_SUFFIX}`);
  const cellAt = useCallback((x: number, y: number) => target.layer.get(x, y), [target]);
  const problem = useMemo(() => problemOf(target, region), [target, region]);
  const submit = (key: string, work: () => Promise<string | null>) =>
    submitSampleWrite(editor, generator, key, work);
  const schema = useMemo(
    () =>
      Schema.toStandardSchemaV1(
        Schema.Struct({
          name: Schema.String.check(
            Schema.makeFilter((value) => {
              const trimmed = value.trim();
              if (trimmed === "") return words.enterRulesName;
              if (
                editor.connection.state.data.has(editor.assetFileOf(`${trimmed}${RULES_SUFFIX}`))
              ) {
                return t.tilemap.fileExists;
              }
              return true;
            }),
          ),
        }),
      ),
    [editor],
  );
  const form = useForm({
    defaultValues: { name: draft.name },
    validators: { onChange: schema },
    onSubmit: ({ value }) => {
      const active = generator.store.state.sampleDraft;
      if (!active || problemOf(target, active.region) !== null) return;
      const trimmed = value.name.trim();
      return submit(destinationOf(trimmed), () =>
        createRules(editor, target, active.region, trimmed, symmetriesOf),
      );
    },
  });
  const capabilities = wfcCapabilities(editor.project);
  const canAddSample = path !== null && canLearn(editor, path) && capabilities.canAddSamples;
  const cancelButton = (
    <Button look="plain" type="button" onClick={() => generator.sample(false)}>
      {words.cancel}
    </Button>
  );
  return (
    <div role="group" aria-label={words.fromRegion} {...stylex.props(styles.form)}>
      <MapPicture tileset={target.tileset} box={region} cellAt={cellAt} width={280} height={160} />
      <div {...stylex.props(styles.fields)}>
        {problem !== null && <p {...stylex.props(styles.problem)}>{problem}</p>}
        {capabilities.canCreateRules && (
          <form
            onKeyDown={(event) => {
              if (!isComposing(event)) return;
              if (event.key === "Escape") event.stopPropagation();
              else if (event.key === "Enter") event.preventDefault();
            }}
            onSubmit={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (!form.state.isSubmitting) void form.handleSubmit();
            }}
          >
            <form.Field name="name">
              {(field) => {
                const error = issueText(field.state.meta.errors);
                return (
                  <>
                    <div {...stylex.props(styles.buttons)}>
                      <TextInput
                        label={words.rulesName}
                        value={field.state.value}
                        invalid={error !== null}
                        style={styles.name}
                        onBlur={field.handleBlur}
                        onChange={(next) => {
                          field.handleChange(next);
                          generator.editSampleName(next);
                        }}
                      />
                      <form.Subscribe
                        selector={(state) => ({
                          canSubmit: state.canSubmit,
                          isSubmitting: state.isSubmitting,
                          name: state.values.name,
                          empty: state.values.name.trim() === "",
                        })}
                      >
                        {({ canSubmit, isSubmitting, name, empty }) => (
                          <Button
                            look="primary"
                            type="submit"
                            disabled={
                              !canSubmit ||
                              isSubmitting ||
                              empty ||
                              problem !== null ||
                              pending.has(destinationOf(name))
                            }
                          >
                            {words.create}
                          </Button>
                        )}
                      </form.Subscribe>
                      {!canAddSample && cancelButton}
                    </div>
                    <FormError message={error} />
                  </>
                );
              }}
            </form.Field>
          </form>
        )}
        {(canAddSample || !capabilities.canCreateRules) && (
          <div {...stylex.props(styles.buttons)}>
            {canAddSample && (
              <Button
                disabled={problem !== null || pending.has(editor.assetFileOf(path))}
                onClick={() =>
                  void submit(editor.assetFileOf(path), () =>
                    addSamples(editor, target, [region], path),
                  )
                }
              >
                {words.addTo(titleOf(path))}
              </Button>
            )}
            {cancelButton}
          </div>
        )}
      </div>
    </div>
  );
}
