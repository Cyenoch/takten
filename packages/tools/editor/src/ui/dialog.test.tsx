import type { Dialog as BaseDialogType } from "@base-ui/react/dialog";
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { Dialog as DialogType } from "./dialog";
import type { PopupRoot as PopupRootType } from "./popupRoot";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "./testBundle";
import { installTestDom } from "./testDomHarness";

interface CompiledDialogMods {
  readonly Dialog: typeof DialogType;
  readonly PopupRoot: typeof PopupRootType;
  readonly css: string;
}

let mods: CompiledDialogMods;
let Base: typeof BaseDialogType;

beforeAll(async () => {
  const domBoot = installTestDom();
  try {
    ({ Dialog: Base } = await import("@base-ui/react/dialog"));
  } finally {
    domBoot.cleanup();
  }
  const uiDir = import.meta.dir;
  const { mods: imported, css } = await compileEditorTestModule<Omit<CompiledDialogMods, "css">>({
    resolveFrom: uiDir,
    code: `
export { Dialog } from ${JSON.stringify(join(uiDir, "dialog.tsx"))};
export { PopupRoot } from ${JSON.stringify(join(uiDir, "popupRoot.ts"))};
`,
  });
  mods = { ...imported, css };
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

describe("Dialog PopupRoot portal container", () => {
  let portalSpy: ReturnType<typeof spyOn> | null = null;

  afterEach(() => {
    portalSpy?.mockRestore();
    portalSpy = null;
  });

  test("passes undefined container without PopupRoot and passes popout body inside PopupRoot", () => {
    const containers: unknown[] = [];
    const portalObj = Base.Portal as unknown as {
      render: (props: { readonly container?: unknown }, ref: unknown) => unknown;
    };
    const originalRender = portalObj.render;
    portalSpy = spyOn(portalObj, "render").mockImplementation((props, ref) => {
      containers.push(props.container);
      return originalRender(props, ref);
    });

    const { Dialog, PopupRoot } = mods;

    // Main editor window (no PopupRoot provider -> container is undefined -> defaults to main document.body).
    renderToStaticMarkup(
      <Dialog open label="Main Dialog" onClose={() => {}}>
        <span>body</span>
      </Dialog>,
    );
    expect(containers).toEqual([undefined]);

    // Popout window (`AwayPanels` provides `<PopupRoot value={awayBody}>`).
    const awayBody = { tagName: "BODY", ownerDocument: { body: null } } as unknown as HTMLElement;
    renderToStaticMarkup(
      <PopupRoot value={awayBody}>
        <Dialog open label="Away Dialog" onClose={() => {}}>
          <span>body</span>
        </Dialog>
      </PopupRoot>,
    );
    expect(containers).toEqual([undefined, awayBody]);
  });

  test("supports size='command' (640px width) while keeping default width and closeLabel/closeDisabled intact", () => {
    const portalObj = Base.Portal as unknown as {
      render: (
        props: { readonly children?: ReactNode; readonly keepMounted?: boolean },
        ref: unknown,
      ) => ReactElement | null;
    };
    const originalRender = portalObj.render;
    portalSpy = spyOn(portalObj, "render").mockImplementation((props, ref) => {
      const tree = originalRender({ ...props, keepMounted: true }, ref);
      return tree ? cloneElement(tree, undefined, props.children) : null;
    });

    const { Dialog, css } = mods;
    const defaultHtml = renderToStaticMarkup(
      <Dialog open titled closeLabel="Dismiss" closeDisabled label="Default" onClose={() => {}}>
        <span>body</span>
      </Dialog>,
    );
    const defaultMatch = defaultHtml.match(/role="dialog"[^>]*class="([^"]+)"/);
    expect(defaultMatch).not.toBeNull();
    const defaultRules = defaultMatch![1]!
      .split(/\s+/)
      .filter(Boolean)
      .flatMap((cls) => css.match(new RegExp(`\\.${cls}(?![\\w-])[^{]*\\{[^}]*\\}`, "g")) ?? [])
      .join("\n");
    expect(defaultRules).toContain("width:min(560px,90vw)");
    expect(defaultHtml).toContain('aria-label="Dismiss"');
    expect(defaultHtml).toMatch(/<button[^>]*aria-disabled="true"[^>]*aria-label="Dismiss"/);

    const commandHtml = renderToStaticMarkup(
      <Dialog open size="command" label="Command" onClose={() => {}}>
        <span>command</span>
      </Dialog>,
    );
    const commandMatch = commandHtml.match(/role="dialog"[^>]*class="([^"]+)"/);
    expect(commandMatch).not.toBeNull();
    const commandRules = commandMatch![1]!
      .split(/\s+/)
      .filter(Boolean)
      .flatMap((cls) => css.match(new RegExp(`\\.${cls}(?![\\w-])[^{]*\\{[^}]*\\}`, "g")) ?? [])
      .join("\n");
    expect(commandRules).toContain("max-width:640px");
    expect(commandRules).toContain("width:min(640px,92vw)");
  });
});
