import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { defineComponent, enumField, shortString } from "@takten/ecs";
import { ComponentRegistry } from "@takten/scene";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../ui/testBundle";
import { installTestDom } from "../ui/testDomHarness";
import type { EditorService } from "./editor";
import type { Field as FieldType } from "./fields";
import type { EditorProvider as EditorProviderType } from "./hooks";
import { Store } from "./store";

interface CompiledMods {
  readonly Field: typeof FieldType;
  readonly EditorProvider: typeof EditorProviderType;
}

let mods: CompiledMods;

beforeAll(async () => {
  const clientDir = import.meta.dir;
  ({ mods } = await compileEditorTestModule<CompiledMods>({
    resolveFrom: clientDir,
    code: `
export { Field } from ${JSON.stringify(join(clientDir, "fields.tsx"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

function getInputProps(input: HTMLInputElement) {
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
  return propsKey
    ? (
        input as unknown as Record<
          string,
          {
            readonly onChange?: (ev: unknown) => void;
            readonly onBlur?: (ev: unknown) => void;
            readonly onKeyDown?: (ev: unknown) => void;
          }
        >
      )[propsKey]
    : undefined;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  input.value = value;
  const props = getInputProps(input);
  if (props?.onChange) {
    props.onChange({ target: input, currentTarget: input });
    return;
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function pressKey(input: HTMLInputElement, key: string): void {
  const props = getInputProps(input);
  props?.onKeyDown?.({
    key,
    target: input,
    currentTarget: input,
    nativeEvent: { isComposing: false },
    preventDefault() {},
  });
}

function blurInput(input: HTMLInputElement): void {
  const props = getInputProps(input);
  props?.onBlur?.({ target: input, currentTarget: input });
}

describe("Inspector ScalarLogicalValue fields (enumField & shortString)", () => {
  let cleanupDom: (() => void) | undefined;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    cleanupDom?.();
    cleanupDom = undefined;
  });

  test("renders enumField dropdown and shortString text input with UTF-8 byte validation", async () => {
    const dom = installTestDom();
    const prevNodeFilter = (globalThis as Record<string, unknown>).NodeFilter;
    (globalThis as Record<string, unknown>).NodeFilter = { SHOW_TEXT: 4 };
    (
      dom.doc as unknown as { createTreeWalker: (root: unknown) => { nextNode(): unknown } }
    ).createTreeWalker = () => ({
      nextNode: () => null,
    });
    cleanupDom = () => {
      if (prevNodeFilter === undefined) Reflect.deleteProperty(globalThis, "NodeFilter");
      else (globalThis as Record<string, unknown>).NodeFilter = prevNodeFilter;
      dom.cleanup();
    };

    const RouteState = defineComponent("RouteState", {
      screen: enumField(["lobby", "run", "results"], "lobby"),
      tag: shortString(8, "entry"),
    });
    const registry = new ComponentRegistry().register(RouteState);
    const compType = registry.get("RouteState")!;
    const screenType = compType.fields.get("screen")!;
    const tagType = compType.fields.get("tag")!;

    const stubEditor = {
      connection: new Store({ assets: [], data: new Map(), documents: new Map() }),
      extensions: new Store({ fileKinds: [] }),
      ui: new Store({ file: "scenes/main.scene" }),
      registry,
    } as unknown as EditorService;

    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    let committedScreen: unknown = "lobby";
    let committedTag: unknown = "entry";

    const renderFields = async () => {
      await act(async () => {
        root!.render(
          createElement(
            mods.EditorProvider,
            { value: stubEditor },
            createElement(
              "div",
              null,
              createElement(mods.Field, {
                type: screenType,
                field: {
                  label: "Screen",
                  value: committedScreen as string,
                  readOnly: false,
                  set: (next) => {
                    committedScreen = next;
                  },
                  drag: () => ({
                    update: () => {},
                    commit: () => Promise.resolve(),
                    bail: () => Promise.resolve(),
                  }),
                },
              }),
              createElement(mods.Field, {
                type: tagType,
                field: {
                  label: "Tag",
                  value: committedTag as string,
                  readOnly: false,
                  set: (next) => {
                    committedTag = next;
                  },
                  drag: () => ({
                    update: () => {},
                    commit: () => Promise.resolve(),
                    bail: () => Promise.resolve(),
                  }),
                },
              }),
            ),
          ),
        );
      });
    };

    await renderFields();

    // enumField renders a Choice dropdown trigger showing current value and listing options when clicked.
    const trigger = container.querySelector(
      'button[aria-label="Screen: lobby"]',
    ) as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain("lobby");
    await act(async () => {
      trigger.click();
    });
    const options = Array.from(document.querySelectorAll('[role="option"]'));
    const runOption = options.find((el) => el.textContent?.includes("run")) as
      HTMLElement | undefined;
    expect(runOption).toBeDefined();
    await act(async () => {
      runOption!.click();
    });
    expect(committedScreen).toBe("run");
    await renderFields();
    expect(container.querySelector('button[aria-label="Screen: run"]')).not.toBeNull();

    // shortString renders a text input that validates UTF-8 maxBytes (8) and rejects over-limit commits.
    const tagInput = container.querySelector('input[aria-label="Tag"]') as HTMLInputElement;
    expect(tagInput).not.toBeNull();
    expect(tagInput.value).toBe("entry");
    expect(tagInput.getAttribute("aria-invalid")).toBe("false");

    await act(async () => {
      setInputValue(tagInput, "too-long-value");
    });
    expect(tagInput.getAttribute("aria-invalid")).toBe("true");
    await act(async () => {
      pressKey(tagInput, "Enter");
    });
    expect(committedTag).toBe("entry");

    // Blur while invalid discards back to last valid value.
    await act(async () => {
      blurInput(tagInput);
    });
    expect(tagInput.value).toBe("entry");
    expect(tagInput.getAttribute("aria-invalid")).toBe("false");

    // Multi-byte UTF-8 string exceeding 8 bytes (e.g. 3 CJK chars = 9 UTF-8 bytes) is flagged invalid.
    await act(async () => {
      setInputValue(tagInput, "日本語");
    });
    expect(tagInput.getAttribute("aria-invalid")).toBe("true");
    await act(async () => {
      pressKey(tagInput, "Enter");
    });
    expect(committedTag).toBe("entry");

    // Valid edit within 8 UTF-8 bytes commits on Enter.
    await act(async () => {
      setInputValue(tagInput, "boss-2");
    });
    expect(tagInput.getAttribute("aria-invalid")).toBe("false");
    await act(async () => {
      pressKey(tagInput, "Enter");
    });
    expect(committedTag).toBe("boss-2");
    await renderFields();
    expect((container.querySelector('input[aria-label="Tag"]') as HTMLInputElement).value).toBe(
      "boss-2",
    );
  });
});
