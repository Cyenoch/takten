import * as stylex from "@stylexjs/stylex";
import { type VoxelDocument, type VoxelPoint } from "@takten/voxel";
import { useState } from "react";
import { assetNames, useEditor, useSession } from "../../client/api";
import { Button, FieldLabel, FieldRow, isProjectPath, TextInput } from "../../ui";
import { GridControls, Options, styles, words } from "./controls";
import { Draft } from "./workspace";

import { recipeDocument, recipes, type Recipe } from "./model";
export default function Create({ close }: { close(): void }) {
  const editor = useEditor();
  const [name, setName] = useState("models/model");
  const [recipe, setRecipe] = useState<Recipe>("blank");
  const [size, setSize] = useState<VoxelPoint>([32, 32, 32]);
  const [pivot, setPivot] = useState<VoxelPoint>([16, 0, 16]);
  const [scale, setScale] = useState(0.05);
  const [submitting, setSubmitting] = useState(false);
  const [draft, setDraft] = useState<VoxelDocument>();
  const configured = editor.hasCommand("voxel.edit");
  const path = name.trim().replace(/\.voxel$/, "") + ".voxel";
  const file = editor.assetFileOf(path);
  useSession((state) => state.data);
  const error =
    !isProjectPath(path) || path === ".voxel"
      ? words.invalidPath
      : assetNames(editor).has(path)
        ? words.taken
        : null;
  const submit = async () => {
    if (error || submitting) return;
    setSubmitting(true);
    try {
      const create = recipeDocument(recipe, size, pivot, scale);
      if (!configured) {
        setDraft(create);
        return;
      }
      const { revision } = await editor.connection.request({ type: "list" });
      if (
        await editor.sendAll(
          words.create,
          [{ name: "voxel.edit", input: { file, create } }],
          revision,
        )
      ) {
        close();
        editor.open(file);
      }
    } catch (reason) {
      editor.report(reason);
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <form
      {...stylex.props(styles.form)}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <FieldRow>
        <FieldLabel>{words.file}</FieldLabel>
        <TextInput label={words.file} value={name} onChange={setName} />
      </FieldRow>
      <FieldRow>
        <FieldLabel>{words.recipe}</FieldLabel>
        <Options label={words.recipe} value={recipe} items={recipes} onChange={setRecipe} />
      </FieldRow>
      <GridControls
        size={size}
        pivot={pivot}
        scale={scale}
        setScale={setScale}
        setPivot={setPivot}
        setSize={(next) => {
          setSize(next);
          setPivot([next[0] / 2, 0, next[2] / 2]);
        }}
      />
      {error && (
        <span role="alert" {...stylex.props(styles.error)}>
          {error}
        </span>
      )}
      {!configured && <div {...stylex.props(styles.hint)}>{words.setup}</div>}
      <Button type="submit" look="primary" disabled={!!error || submitting}>
        {configured ? words.create : words.draft}
      </Button>
      {draft && <Draft doc={draft} close={() => setDraft(undefined)} />}
    </form>
  );
}
