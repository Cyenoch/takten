import * as stylex from "@stylexjs/stylex";
import { useForm } from "@tanstack/react-form";

import {
  Button,
  Dialog,
  FormError,
  IconButton,
  isComposing,
  issueText,
  Menu,
  MenuChoice,
  MenuItems,
  MenuSeparator,
  TextInput,
  type MenuEntry,
} from "../../ui";
import { space } from "../../ui/tokens.stylex";
import { layoutNameSchema } from "../forms";
import { useEditor, useExtensions } from "../hooks";
import { actionTitle, t } from "../messages";
import { useStore, type Store } from "../store";
import { layoutKeys, layoutTitle } from "./actions";
import { ownName, type Workspace } from "./workspace";

const styles = stylex.create({
  form: { display: "flex", flexDirection: "column", gap: space.s, padding: space.xl },
  row: { display: "flex", gap: space.l },
});

/** Layouts to choose from, what can be done with the one in use, and every panel. */
function Items({ workspace }: { readonly workspace: Workspace }) {
  const editor = useEditor();
  const { current } = useStore(workspace, (state) => state);
  const actions = useExtensions((state) => state.actions);
  const entries = ["layout.undo", "layout.restore", "layout.save", "layout.delete"].flatMap(
    (id): MenuEntry[] => {
      const action = actions.find((a) => a.id === id);
      if (!action) return [];
      const blocked = editor.blocked(action);
      if (id === "layout.restore") {
        if (ownName(current) !== undefined) return [];
        return [
          {
            id,
            title: "Reset Current Layout",
            disabled: blocked !== null,
            run: () => editor.perform(action),
          },
        ];
      }
      if (blocked !== null) return [];
      return [{ id, title: actionTitle(action), run: () => editor.perform(action) }];
    },
  );
  return (
    <>
      <MenuChoice
        title={t.layout.title}
        value={current}
        items={layoutKeys(workspace).map((key) => ({ value: key, title: layoutTitle(key) }))}
        closes
        onChange={(key) => workspace.use(key)}
      />
      <MenuSeparator />
      <MenuItems items={entries} />
      <MenuSeparator />
      <MenuItems
        items={workspace.panels.map(({ id, title, icon }) => ({
          id,
          title,
          icon,
          run: () => workspace.show(id),
        }))}
      />
    </>
  );
}

export function LayoutMenu() {
  const { workspace } = useEditor();
  return (
    <Menu trigger={<IconButton icon="layout" label={t.layout.title} />}>
      <Items workspace={workspace} />
    </Menu>
  );
}

export function NameForm({ onSave }: { onSave(name: string): void }) {
  const form = useForm({
    defaultValues: { name: "" },
    validators: { onChange: layoutNameSchema },
    onSubmit: ({ value }) => {
      onSave(value.name.trim());
    },
  });
  return (
    <form
      onKeyDown={(event) => {
        if (!isComposing(event)) return;
        if (event.key === "Escape") event.stopPropagation();
        else if (event.key === "Enter") event.preventDefault();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void form.handleSubmit();
      }}
      {...stylex.props(styles.form)}
    >
      <form.Field name="name">
        {(field) => {
          const error =
            field.state.meta.isTouched || form.state.submissionAttempts > 0
              ? issueText(field.state.meta.errors)
              : null;
          return (
            <>
              <div {...stylex.props(styles.row)}>
                <TextInput
                  label={t.layout.name}
                  placeholder={t.layout.name}
                  value={field.state.value}
                  invalid={error !== null}
                  onBlur={field.handleBlur}
                  onChange={field.handleChange}
                  autoFocus
                />
                <form.Subscribe
                  selector={(state) => ({
                    canSubmit: state.canSubmit,
                    empty: state.values.name.trim() === "",
                  })}
                >
                  {({ canSubmit, empty }) => (
                    <Button look="primary" type="submit" disabled={!canSubmit || empty}>
                      {t.action.save}
                    </Button>
                  )}
                </form.Subscribe>
              </div>
              <FormError message={error} />
            </>
          );
        }}
      </form.Field>
    </form>
  );
}

/** Asks for the name of a new layout. */
export function NameLayout({ naming }: { readonly naming: Store<{ readonly open: boolean }> }) {
  const { workspace, notices } = useEditor();
  const open = useStore(naming, (state) => state.open);
  const close = () => naming.set({ open: false });
  return (
    <Dialog label={t.layout.saveAs} open={open} onClose={close}>
      <NameForm
        onSave={(name) => {
          workspace.saveAs(name);
          notices.add({ title: t.layout.saved(name), type: "done", timeout: 2500 });
          close();
        }}
      />
    </Dialog>
  );
}
