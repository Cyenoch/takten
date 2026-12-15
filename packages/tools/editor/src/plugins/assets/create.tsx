import * as stylex from "@stylexjs/stylex";
import { useState } from "react";

import { createFile, t, useEditor, useExtensions, type FileKind } from "../../client/api";
import { IconButton, Popover, RowButton } from "../../ui";
import { space } from "../../ui/tokens.stylex";

const styles = stylex.create({
  list: { display: "grid", minWidth: 200, padding: space.s },
});

function pickFiles(then: (files: readonly File[]) => void) {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.onchange = () => then([...(input.files ?? [])]);
  input.click();
}

/** Files of this computer, and every file that has a template or a form of its own, e.g. scenes and tile sets. */
export function CreateMenu({ onAdd }: { onAdd(files: readonly File[]): void }) {
  const editor = useEditor();
  const kinds = useExtensions((state) => state.fileKinds).filter((kind) => kind.create);
  const [form, setForm] = useState<FileKind | null>(null);
  return (
    <Popover
      label={t.assets.create}
      trigger={<IconButton icon="plus" label={t.assets.create} onClick={() => setForm(null)} />}
    >
      {(close) => {
        const Form = form?.create?.form;
        if (Form) return <Form close={close} />;
        return (
          <div role="menu" aria-label={t.assets.create} {...stylex.props(styles.list)}>
            <RowButton
              icon="plus"
              onPress={() => {
                close();
                pickFiles(onAdd);
              }}
            >
              {t.assets.addFiles}
            </RowButton>
            {kinds.flatMap((kind) => {
              const { templates = [], form: hasForm } = kind.create ?? {};
              if (hasForm) {
                return [
                  <RowButton key={kind.title} icon={kind.icon} onPress={() => setForm(kind)}>
                    {kind.title}
                  </RowButton>,
                ];
              }
              return templates.map((template) => (
                <RowButton
                  key={`${kind.title}/${template.title}`}
                  icon={kind.icon}
                  onPress={() => {
                    close();
                    void createFile(editor, kind, template);
                  }}
                >
                  {templates.length > 1 ? `${kind.title}: ${template.title}` : kind.title}
                </RowButton>
              ));
            })}
          </div>
        );
      }}
    </Popover>
  );
}
