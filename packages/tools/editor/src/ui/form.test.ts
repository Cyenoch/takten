import { builtinCommands } from "@takten/commands";
import { FormApi } from "@tanstack/react-form";
import { expect, test } from "bun:test";
import { Option, Schema } from "effect";

import { assetRenameSchemaFor, entityRenameSchema, layoutNameSchema } from "../client/forms";
import { t } from "../client/messages";
import { assetRenamePath, createInlineRename, issueText } from "./formValidation";

test("inline rename cancels on Escape without committing on blur, and submits once on Enter", async () => {
  // Escape while onDone synchronously blurs the input once (just like list.current.focus() does).
  const escCalls: string[] = [];
  let escBlurred = false;
  let escCtrl!: ReturnType<typeof createInlineRename>;
  const escForm = new FormApi({
    defaultValues: { name: "ambient" },
    validators: { onChange: entityRenameSchema },
    onSubmit: ({ value }) => escCtrl.onSubmitValue(value.name),
  });
  escForm.mount();
  escCtrl = createInlineRename({
    initial: "ambient",
    onDone: (to) => {
      escCalls.push(to);
      if (!escBlurred) {
        escBlurred = true;
        const hasError = issueText(escForm.state.fieldMeta.name?.errors ?? []) !== null;
        escCtrl.onBlur(hasError);
      }
    },
    submit: () => escForm.handleSubmit(),
  });
  escForm.setFieldValue("name", "ambient_esc");
  escCtrl.onEscape();
  await Bun.sleep(10);
  expect(escCalls).toEqual(["ambient"]);

  // Enter submits once even when onDone synchronously blurs the input.
  const enterCalls: string[] = [];
  let enterBlurred = false;
  let enterCtrl!: ReturnType<typeof createInlineRename>;
  const enterForm = new FormApi({
    defaultValues: { name: "ambient" },
    validators: { onChange: entityRenameSchema },
    onSubmit: ({ value }) => enterCtrl.onSubmitValue(value.name),
  });
  enterForm.mount();
  enterCtrl = createInlineRename({
    initial: "ambient",
    onDone: (to) => {
      enterCalls.push(to);
      if (!enterBlurred) {
        enterBlurred = true;
        const hasError = issueText(enterForm.state.fieldMeta.name?.errors ?? []) !== null;
        enterCtrl.onBlur(hasError);
      }
    },
    submit: () => enterForm.handleSubmit(),
  });
  enterForm.setFieldValue("name", "ambient_ok");
  enterCtrl.onEnter();
  await Bun.sleep(10);
  expect(enterCalls).toEqual(["ambient_ok"]);
});

test("inline rename ignores Enter and Escape during IME composition (isComposing or keyCode 229)", async () => {
  const calls: string[] = [];
  let ctrl!: ReturnType<typeof createInlineRename>;
  const form = new FormApi({
    defaultValues: { name: "ambient" },
    validators: { onChange: entityRenameSchema },
    onSubmit: ({ value }) => ctrl.onSubmitValue(value.name),
  });
  form.mount();
  ctrl = createInlineRename({
    initial: "ambient",
    onDone: (to) => calls.push(to),
    submit: () => form.handleSubmit(),
  });
  form.setFieldValue("name", "hero_ime");

  const makeKey = (key: string, ime: { isComposing?: boolean; keyCode?: number }) => {
    let prevented = false;
    return {
      event: {
        key,
        nativeEvent: ime,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {},
      },
      wasPrevented: () => prevented,
    };
  };

  for (const ime of [
    { isComposing: true, keyCode: 13 },
    { isComposing: false, keyCode: 229 },
  ]) {
    const enter = makeKey("Enter", ime);
    ctrl.onKeyDown(enter.event);
    const esc = makeKey("Escape", ime);
    ctrl.onKeyDown(esc.event);
    await Bun.sleep(10);
    expect(calls).toEqual([]);
    expect(enter.wasPrevented()).toBe(false);
    expect(esc.wasPrevented()).toBe(false);
  }

  // After composition ends, a real Enter commits once.
  const realEnter = makeKey("Enter", { isComposing: false, keyCode: 13 });
  ctrl.onKeyDown(realEnter.event);
  await Bun.sleep(10);
  expect(realEnter.wasPrevented()).toBe(true);
  expect(calls).toEqual(["hero_ime"]);
});

test("a form with Effect Schema refuses an invalid entity name and reports why", async () => {
  const submitted: string[] = [];
  const form = new FormApi({
    defaultValues: { name: "" },
    validators: { onChange: entityRenameSchema },
    onSubmit: ({ value }) => {
      submitted.push(value.name.trim());
    },
  });
  form.mount();

  // Empty name is rejected with a clear message.
  await form.handleSubmit();
  expect(submitted).toEqual([]);
  expect(issueText(form.state.fieldMeta.name?.errors ?? [])).toBe(t.validation.emptyName);

  // Invalid identifier is rejected with its rule.
  form.setFieldValue("name", "bad name/1");
  await form.handleSubmit();
  expect(submitted).toEqual([]);
  expect(issueText(form.state.fieldMeta.name?.errors ?? [])).toBe(t.problems.reasons.id);

  // Valid identifier submits cleanly.
  form.setFieldValue("name", "hero_2");
  await form.handleSubmit();
  expect(submitted).toEqual(["hero_2"]);
});

test("layout and asset name forms refuse empty or unsafe names and accept valid ones", async () => {
  const layoutSaved: string[] = [];
  const layoutForm = new FormApi({
    defaultValues: { name: "   " },
    validators: { onChange: layoutNameSchema },
    onSubmit: ({ value }) => {
      layoutSaved.push(value.name.trim());
    },
  });
  layoutForm.mount();
  await layoutForm.handleSubmit();
  expect(layoutSaved).toEqual([]);
  expect(issueText(layoutForm.state.fieldMeta.name?.errors ?? [])).toBe(t.validation.layoutName);

  layoutForm.setFieldValue("name", "Level Edit");
  await layoutForm.handleSubmit();
  expect(layoutSaved).toEqual(["Level Edit"]);

  const assetSaved: string[] = [];
  const assetForm = new FormApi({
    defaultValues: { name: "../escape.png" },
    validators: { onChange: assetRenameSchemaFor("assets") },
    onSubmit: ({ value }) => {
      assetSaved.push(value.name.trim());
    },
  });
  assetForm.mount();
  await assetForm.handleSubmit();
  expect(assetSaved).toEqual([]);
  expect(issueText(assetForm.state.fieldMeta.name?.errors ?? [])).toBe(t.validation.invalidPath);

  assetForm.setFieldValue("name", "lantern.png");
  await assetForm.handleSubmit();
  expect(assetSaved).toEqual(["lantern.png"]);
});

test("asset rename validation agrees with asset.rename path rules for root and prefixed destinations", async () => {
  const renameCommand = builtinCommands.find((c) => c.name === "asset.rename");
  expect(renameCommand).toBeDefined();
  const cases = [
    "lantern.png",
    "enemies/slime.png",
    "a/b/c.tilemap.json",
    "",
    "   ",
    ".",
    "..",
    "../escape.png",
    "enemies/../slime.png",
    "enemies/./slime.png",
    "/abs.png",
    "enemies//slime.png",
    "enemies/",
    "a\\b.png",
    "C:x.png",
    "bad\0name.png",
  ];
  for (const parent of ["", "assets", "assets/enemies"]) {
    for (const input of cases) {
      const trimmed = input.trim();
      const destination = assetRenamePath(parent, trimmed);
      const commandAccepts =
        trimmed !== "" &&
        Option.isSome(
          Schema.decodeUnknownOption(renameCommand!.input)(
            {
              from: assetRenamePath(parent, "old.png"),
              to: destination,
            },
            { onExcessProperty: "error" },
          ),
        );
      const submitted: string[] = [];
      const form = new FormApi({
        defaultValues: { name: input },
        validators: { onChange: assetRenameSchemaFor(parent) },
        onSubmit: ({ value }) => {
          submitted.push(value.name.trim());
        },
      });
      form.mount();
      await form.handleSubmit();
      expect({ parent, input, destination, accepted: submitted.length === 1 }).toEqual({
        parent,
        input,
        destination,
        accepted: commandAccepts,
      });
    }
  }
});
