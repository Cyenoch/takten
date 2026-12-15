import type { Dialog as BaseDialogType } from "@base-ui/react/dialog";
import type { Tabs as BaseTabsType } from "@base-ui/react/tabs";
import type { Toast as ToastType } from "@base-ui/react/toast";
import type { Tooltip as BaseTooltipType } from "@base-ui/react/tooltip";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { openWebView } from "@takten/tools-host";
import { mkdtemp, rm } from "node:fs/promises";

setDefaultTimeout(30_000);
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { editorStyles } from "../styles";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "./testBundle";
import type * as UiModule from "./index";
import { installTestDom } from "./testDomHarness";
import type { color as ColorTokens } from "./tokens.stylex";

interface CompiledMods {
  readonly ui: typeof UiModule;
  readonly color: typeof ColorTokens;
  readonly css: string;
}

let tempDir = "";
let mods: CompiledMods;
let BaseDialog: typeof BaseDialogType;
let BaseTabs: typeof BaseTabsType;
let Toast: typeof ToastType;
let BaseTooltip: typeof BaseTooltipType;

beforeAll(async () => {
  const domBoot = installTestDom();
  try {
    ({ Dialog: BaseDialog } = await import("@base-ui/react/dialog"));
    ({ Tabs: BaseTabs } = await import("@base-ui/react/tabs"));
    ({ Toast } = await import("@base-ui/react/toast"));
    ({ Tooltip: BaseTooltip } = await import("@base-ui/react/tooltip"));
  } finally {
    domBoot.cleanup();
  }
  tempDir = await mkdtemp(join(tmpdir(), "takten-ui-primitives-test-"));
  const uiDir = import.meta.dir;
  const { mods: imported, css } = await compileEditorTestModule<Omit<CompiledMods, "css">>({
    resolveFrom: uiDir,
    code: `
export * as ui from ${JSON.stringify(join(uiDir, "index.ts"))};
export { color } from ${JSON.stringify(join(uiDir, "tokens.stylex.ts"))};
`,
  });
  mods = { ...imported, css };
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

function cssRulesForClasses(css: string, classAttr: string): string {
  const classes = classAttr.split(/\s+/).filter(Boolean);
  const matched: string[] = [];
  for (const cls of classes) {
    const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\.${escaped}(?![\\w-])[^{]*\\{[^}]*\\}`, "g");
    const hits = css.match(re);
    if (hits) matched.push(...hits);
  }
  return matched.join("\n");
}

function resolveCssVarValue(css: string, varRef: string): string | null {
  const match = varRef.match(/var\((--[\w-]+)\)/);
  if (!match) return varRef;
  const name = match[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const def = css.match(new RegExp(`${name}:([^;}]+)`));
  return def ? def[1]! : null;
}

describe("Core UI primitives & Neutral Carbon Craft foundation", () => {
  const spies: Array<ReturnType<typeof spyOn>> = [];

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    spies.length = 0;
  });

  test("PanelToolbar reuses shared.panelBar with 36px rhythm and bottom hairline", () => {
    const {
      ui: { PanelToolbar, SearchInput },
      css,
    } = mods;
    const html = renderToStaticMarkup(
      <PanelToolbar label="Files toolbar">
        <SearchInput label="Search" clearLabel="Clear" value="" onChange={() => {}} />
      </PanelToolbar>,
    );
    const barMatch = html.match(/<div role="group" aria-label="Files toolbar" class="([^"]+)">/);
    expect(barMatch).not.toBeNull();
    const barCss = cssRulesForClasses(css, barMatch![1]!);
    expect(barCss).toContain("min-height:36px");
    expect(barCss).toContain("padding-block:5px");
    expect(barCss).toContain("gap:4px");
    expect(barCss).toContain("border-bottom-width:1px");
    expect(barCss).toContain("border-bottom-style:solid");
    expect(barCss).toContain("flex-shrink:0");
  });

  test("Tabs separates overflowing tab strip from opaque end container, uses listNear on onPanel, and avoids passive JSX onWheel", () => {
    const {
      ui: { Tabs },
      css,
    } = mods;
    const listObj = BaseTabs.List as unknown as {
      render: (props: { readonly onWheel?: unknown }, ref: unknown) => ReactNode;
    };
    const originalListRender = listObj.render;
    const wheelProps: unknown[] = [];
    spies.push(
      spyOn(listObj, "render").mockImplementation((props, ref) => {
        wheelProps.push(props.onWheel);
        return originalListRender(props, ref);
      }),
    );

    const html = renderToStaticMarkup(
      <Tabs
        label="Left panel"
        shown="search"
        onShow={() => {}}
        tabs={[
          { id: "entities", title: "Entities" },
          { id: "files", title: "Files" },
          { id: "search", title: "Search" },
        ]}
        end={<button type="button">-</button>}
      >
        <div>body</div>
      </Tabs>,
    );

    const listMatch = html.match(/role="tablist"[^>]*class="([^"]+)"/);
    expect(listMatch).not.toBeNull();
    const listCss = cssRulesForClasses(css, listMatch![1]!);
    expect(listCss).toContain("flex:1 1 0");
    expect(listCss).toContain("padding-inline-end:4px");

    const endMatch = html.match(/data-tabs-end=""[^>]*class="([^"]+)"/);
    expect(endMatch).not.toBeNull();
    const endCss = cssRulesForClasses(css, endMatch![1]!);
    expect(endCss).toContain("background-color:var(");

    const dividerMatch = html.match(/data-tabs-divider=""[^>]*class="([^"]+)"/);
    expect(dividerMatch).not.toBeNull();
    const dividerCss = cssRulesForClasses(css, dividerMatch![1]!);
    expect(dividerCss).toContain("width:1px");
    expect(dividerCss).toContain("height:14px");

    const onPanelHtml = renderToStaticMarkup(
      <Tabs
        label="Panel tabs"
        shown="a"
        onPanel
        onShow={() => {}}
        tabs={[
          { id: "a", title: "Tiles" },
          { id: "b", title: "Terrain" },
        ]}
        end={<button type="button">+</button>}
      >
        <div>body</div>
      </Tabs>,
    );
    const panelListMatch = onPanelHtml.match(/role="tablist"[^>]*class="([^"]+)"/);
    expect(panelListMatch).not.toBeNull();
    const panelListCss = cssRulesForClasses(css, panelListMatch![1]!);
    expect(panelListCss).toContain("flex:0 1 auto");
    expect(wheelProps).toEqual([undefined, undefined]);
  });

  test("Button look='danger' preserves full opacity:1 when disabled so color.disabled does not double-dim", () => {
    const {
      ui: { Button },
      color,
      css,
    } = mods;
    const html = renderToStaticMarkup(
      <Button look="danger" disabled>
        Delete
      </Button>,
    );
    const btnMatch = html.match(/<button[^>]*class="([^"]+)"/);
    expect(btnMatch).not.toBeNull();
    const btnCss = cssRulesForClasses(css, btnMatch![1]!);
    expect(btnCss).toMatch(
      new RegExp(`\\[data-disabled\\][^{]*\\{color:var\\(${color.disabled.slice(4, -1)}\\)\\}`),
    );
    expect(btnCss).toMatch(/\[data-disabled\][^{]*\{opacity:1\}/);
  });

  test("Badge supports subtle vs solid looks while preserving tabular-nums and 4px radius", () => {
    const {
      ui: { Badge },
      color,
      css,
    } = mods;
    const html = renderToStaticMarkup(
      <div>
        <Badge tone="error">5</Badge>
        <Badge tone="error" look="subtle">
          5
        </Badge>
        <Badge tone="warning" look="subtle">
          2
        </Badge>
        <Badge tone="muted" look="subtle">
          9
        </Badge>
      </div>,
    );
    const spans = [...html.matchAll(/<span class="([^"]+)">\d+<\/span>/g)];
    expect(spans).toHaveLength(4);

    const solidErrorCss = cssRulesForClasses(css, spans[0]![1]!);
    const subtleErrorCss = cssRulesForClasses(css, spans[1]![1]!);
    const subtleWarningCss = cssRulesForClasses(css, spans[2]![1]!);
    const subtleMutedCss = cssRulesForClasses(css, spans[3]![1]!);

    expect(solidErrorCss).toContain("border-radius:4px");
    expect(solidErrorCss).toContain("height:16px");
    expect(solidErrorCss).toContain("font-variant-numeric:tabular-nums");
    expect(solidErrorCss).toContain(color.error.slice(4, -1));
    expect(subtleErrorCss).toContain(color.errorSoft.slice(4, -1));
    expect(subtleWarningCss).toContain(color.warningSoft.slice(4, -1));
    expect(subtleMutedCss).toContain(color.field.slice(4, -1));
    expect(subtleMutedCss).toContain(color.inkSecondary.slice(4, -1));
  });

  test("Empty preserves plain text mode and renders optional icon, hint, and action slots", () => {
    const {
      ui: { Button, Empty },
    } = mods;
    const simpleHtml = renderToStaticMarkup(<Empty>No problems</Empty>);
    expect(simpleHtml).toMatch(/^<p class="[^"]+">No problems<\/p>$/);

    const richHtml = renderToStaticMarkup(
      <Empty
        icon="entity"
        hint="Select an entity to view properties"
        action={<Button>New entity</Button>}
      >
        No entity selected
      </Empty>,
    );
    expect(richHtml).toContain("<svg");
    expect(richHtml).toContain("No entity selected");
    expect(richHtml).toContain("Select an entity to view properties");
    expect(richHtml).toContain("<button");
    expect(richHtml).toContain("New entity");
  });

  test("NoticeList maps done toast icon to color.success and warning toast icon to color.warning", () => {
    const {
      ui: { createNotices, NoticeList },
      color,
      css,
    } = mods;
    const portalObj = Toast.Portal as unknown as {
      render: (props: { readonly children?: ReactNode }, ref: unknown) => ReactNode;
    };
    spies.push(spyOn(portalObj, "render").mockImplementation((props) => props.children ?? null));
    spies.push(
      spyOn(Toast, "useToastManager").mockReturnValue({
        toasts: [
          { id: "1", title: "Saved", type: "done" },
          { id: "2", title: "Warning", type: "warning" },
          { id: "3", title: "Failed", type: "error" },
        ],
        add: () => "",
        close: () => {},
        update: () => {},
        promise: async <T,>(p: Promise<T>) => p,
      } as unknown as ReturnType<typeof Toast.useToastManager>),
    );

    const notices = createNotices();
    const html = renderToStaticMarkup(
      <NoticeList notices={notices} label="Notices" closeLabel="Close" />,
    );
    const icons = [...html.matchAll(/<svg[^>]*class="([^"]+)"/g)];
    // Each toast renders its status icon plus the small close IconButton icon (2 SVGs per toast).
    expect(icons.length).toBeGreaterThanOrEqual(6);

    const doneIconCss = cssRulesForClasses(css, icons[0]![1]!);
    const warningIconCss = cssRulesForClasses(css, icons[2]![1]!);
    const errorIconCss = cssRulesForClasses(css, icons[4]![1]!);
    expect(doneIconCss).toContain(color.success.slice(4, -1));
    expect(doneIconCss).not.toContain(color.accent.slice(4, -1));
    expect(warningIconCss).toContain(color.warning.slice(4, -1));
    expect(errorIconCss).toContain(color.error.slice(4, -1));
  });

  test("NoticeList renders Toast.Action CTA button when actionProps is provided", () => {
    const {
      ui: { createNotices, NoticeList },
    } = mods;
    const portalObj = Toast.Portal as unknown as {
      render: (props: { readonly children?: ReactNode }, ref: unknown) => ReactNode;
    };
    spies.push(spyOn(portalObj, "render").mockImplementation((props) => props.children ?? null));
    spies.push(
      spyOn(Toast, "useToastManager").mockReturnValue({
        toasts: [
          {
            id: "1",
            title: "Build error",
            description: "Type mismatch in player.ts",
            type: "error",
            actionProps: { children: "Open Problems", onClick: () => {} },
          },
          { id: "2", title: "Saved", type: "done" },
        ],
        add: () => "",
        close: () => {},
        update: () => {},
        promise: async <T,>(p: Promise<T>) => p,
      } as unknown as ReturnType<typeof Toast.useToastManager>),
    );

    const notices = createNotices();
    const html = renderToStaticMarkup(
      <NoticeList notices={notices} label="Notices" closeLabel="Close" />,
    );
    expect(html).toContain(">Open Problems</button>");
    const buttons = html.match(/<button\b/g) ?? [];
    // 2 close buttons + 1 action button on the first toast
    expect(buttons).toHaveLength(3);
  });

  test("theme.ts binds all --tk-* vars referenced by reset.css and applies dark/light schemes cleanly", () => {
    const {
      ui: { applyTheme },
      css,
    } = mods;

    const tkRefs = [...new Set(css.match(/var\((--tk-[\w-]+)\)/g) ?? [])];
    expect(tkRefs.length).toBeGreaterThanOrEqual(6);
    for (const ref of tkRefs) {
      const name = ref.slice(4, -1);
      expect(css).toContain(`${name}:`);
    }
    expect(css).toMatch(/::placeholder\s*\{\s*color:\s*var\(--tk-muted\);\s*opacity:\s*1;\s*\}/);
    expect(css).not.toContain("opacity: 0.75");
    expect(css).not.toContain("opacity:0.75");
    expect(css).toMatch(
      /::selection\s*\{\s*background:\s*var\(--tk-accent-soft\);\s*color:\s*var\(--tk-ink\);\s*\}/,
    );
    expect(css).toContain("caret-color: var(--tk-accent)");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");

    const fakeDoc = {
      documentElement: { style: { colorScheme: "" } },
      body: { className: "" },
    } as unknown as Document;

    applyTheme("dark", "compact", fakeDoc);
    expect(fakeDoc.documentElement.style.colorScheme).toBe("dark");
    const compactBodyCss = cssRulesForClasses(css, fakeDoc.body.className);
    expect(compactBodyCss).toContain("--tk-muted:");
    expect(compactBodyCss).toContain("--tk-accent:");
    expect(compactBodyCss).toContain("--tk-accent-soft:");
    expect(compactBodyCss).toContain("--tk-ink:");
    expect(compactBodyCss).toContain("--tk-scrollbar:");
    expect(compactBodyCss).toContain("--tk-scrollbar-hover:");

    applyTheme("light", "roomy", fakeDoc);
    expect(fakeDoc.documentElement.style.colorScheme).toBe("light");
    expect(fakeDoc.body.className).not.toBe("");
  });

  test("NumberField supports optional inline unit suffix while keeping label placement backwards compatible", () => {
    const {
      ui: { FieldRow, NumberField },
    } = mods;

    const defaultHtml = renderToStaticMarkup(
      <FieldRow>
        <NumberField
          label="Width"
          unit="px"
          value={100}
          min={0}
          max={999}
          step={1}
          onChange={() => {}}
          onDrag={() => ({ update() {}, commit() {}, bail() {} })}
        />
      </FieldRow>,
    );
    expect(defaultHtml).toContain("Width\u00a0<span");
    expect(defaultHtml).not.toContain("data-unit-suffix");

    const inlineHtml = renderToStaticMarkup(
      <FieldRow>
        <NumberField
          label="Width"
          unit="px"
          unitPlacement="input"
          value={100}
          min={0}
          max={999}
          step={1}
          onChange={() => {}}
          onDrag={() => ({ update() {}, commit() {}, bail() {} })}
        />
      </FieldRow>,
    );
    expect(inlineHtml).not.toContain("Width\u00a0<span");
    expect(inlineHtml).toContain("data-unit-suffix");
    expect(inlineHtml).toContain(">px<");
  });

  test("Dialog restores elevation shadow, 8px panel radius, and 40px hairline-bordered header", () => {
    const {
      ui: { Dialog },
      color,
      css,
    } = mods;
    const portalObj = BaseDialog.Portal as unknown as {
      render: (
        props: { readonly children?: ReactNode; readonly keepMounted?: boolean },
        ref: unknown,
      ) => ReactElement | null;
    };
    const originalRender = portalObj.render;
    spies.push(
      spyOn(portalObj, "render").mockImplementation((props, ref) => {
        const tree = originalRender({ ...props, keepMounted: true }, ref);
        return tree ? cloneElement(tree, undefined, props.children) : null;
      }),
    );

    const html = renderToStaticMarkup(
      <Dialog open titled label="Rename asset" onClose={() => {}}>
        <div>content</div>
      </Dialog>,
    );
    const popupMatch = html.match(/role="dialog"[^>]*class="([^"]+)"/);
    expect(popupMatch).not.toBeNull();
    const popupCss = cssRulesForClasses(css, popupMatch![1]!);
    expect(popupCss).toContain("border-radius:8px");
    expect(popupCss).toContain(color.shadow.slice(4, -1));
    expect(resolveCssVarValue(css, `var(${color.raised.slice(4, -1)})`)).toContain("#313244");

    const titleMatch = html.match(/<h2[^>]*class="([^"]+)"[^>]*>Rename asset<\/h2>/);
    expect(titleMatch).not.toBeNull();
    const titleCss = cssRulesForClasses(css, titleMatch![1]!);
    expect(titleCss).toContain("min-height:40px");
    expect(titleCss).toContain("border-bottom-width:1px");
    expect(html).toContain('aria-label="Close"');

    const untitledHtml = renderToStaticMarkup(
      <Dialog open label="Quick Open" onClose={() => {}}>
        <div>body</div>
      </Dialog>,
    );
    expect(untitledHtml).not.toContain('aria-label="Close"');

    const disabledCloseHtml = renderToStaticMarkup(
      <Dialog open titled closeDisabled label="Saving..." onClose={() => {}}>
        <div>body</div>
      </Dialog>,
    );
    expect(disabledCloseHtml).toMatch(/<button[^>]*aria-disabled="true"[^>]*aria-label="Close"/);
  });

  test("Icon more renders centered circular dots instead of uneven square rects", () => {
    const {
      ui: { Icon },
    } = mods;
    const html = renderToStaticMarkup(<Icon name="more" />);
    expect(html).not.toContain("h.6v.6");
    expect(html).toContain('d="M3.5 8v.01M8 8v.01M12.5 8v.01"');
  });

  test("Picker renders opaque sticky section headers, source tabs, grid+zoom controls, and scroll-margin-top", () => {
    const {
      ui: { Picker },
      color,
      css,
    } = mods;
    const html = renderToStaticMarkup(
      <Picker
        placeholder="Search textures"
        empty="None"
        current="rooms/wall.png"
        defaultViewMode="grid"
        tabs={[
          { id: "all", label: "All", count: 2 },
          { id: "project", label: "Project", count: 1 },
          { id: "builtin", label: "Built-in", count: 1 },
        ]}
        items={[
          {
            id: "enemies/slime.png",
            title: "slime.png",
            group: "enemies",
            tab: "project",
            picture: "/assets/enemies/slime.png",
          },
          {
            id: "rooms/wall.png",
            title: "wall.png",
            group: "rooms",
            tab: "builtin",
            picture: "/assets/rooms/wall.png",
          },
        ]}
        onPick={() => {}}
      />,
    );

    // Sticky section heading is opaque (color.raised) and sticky at top: 0
    const headingMatch = html.match(/data-picker-sticky-heading="" class="([^"]+)"/);
    expect(headingMatch).not.toBeNull();
    const headingCss = cssRulesForClasses(css, headingMatch![1]!);
    expect(headingCss).toContain("position:sticky");
    expect(headingCss).toContain("top:0");
    expect(headingCss).toContain("z-index:2");
    expect(headingCss).toContain(color.raised.slice(4, -1));
    expect(headingCss).toContain("border-bottom-width:1px");

    // Source tabs and Grid + Zoom controls render cleanly
    expect(html).toContain('role="tablist"');
    expect(html).toContain("All");
    expect(html).toContain("Project");
    expect(html).toContain("Built-in");
    expect(html).toContain("80px");
    expect(html).toContain('role="grid"');
    expect(html).toContain('role="row"');

    // Selected tile keeps spatial position and shows data-current without reordering
    const currentIdx = html.indexOf("wall.png");
    const firstIdx = html.indexOf("slime.png");
    expect(firstIdx).toBeLessThan(currentIdx);
    expect(html).toContain('data-current="true"');

    // Tile carries scroll-margin-top >= 32px so keyboard scroll never tucks under sticky header
    const tileMatch = html.match(/data-current="true"[^>]*class="([^"]+)"/);
    expect(tileMatch).not.toBeNull();
    const tileCss = cssRulesForClasses(css, tileMatch![1]!);
    expect(tileCss).toContain("scroll-margin-top:32px");
  });

  test("FieldButton shows inline checkerboard thumbnail when picture is provided", () => {
    const {
      ui: { FieldButton },
    } = mods;
    const html = renderToStaticMarkup(
      <FieldButton
        label="Texture"
        shown="rooms/f9-rim.webp"
        picture="/assets/rooms/f9-rim.webp"
        isPath
      />,
    );
    expect(html).toContain("<img");
    expect(html).toContain('src="/assets/rooms/f9-rim.webp"');
    expect(html).toContain("rooms/f9-rim.webp");
  });

  test("Focus-ring and FieldRow[data-found] stay strictly inset without clipping, and Section headers are opaque sticky", () => {
    const {
      ui: { FieldButton, FieldRow, Section },
      color,
      css,
    } = mods;
    const html = renderToStaticMarkup(
      <Section title="Sprite" open onToggle={() => {}}>
        <FieldRow found>
          <FieldButton label="Texture" shown="hero.png" />
        </FieldRow>
      </Section>,
    );

    // Sticky Section header uses opaque color.panel
    const headMatch = html.match(/<section[^>]*><div class="([^"]+)">/);
    expect(headMatch).not.toBeNull();
    const headCss = cssRulesForClasses(css, headMatch![1]!);
    expect(headCss).toContain("position:sticky");
    expect(headCss).toContain("top:0");
    expect(headCss).toContain(color.panel.slice(4, -1));

    // FieldRow[data-found] uses inset box-shadow instead of protruding outline-offset: 3px
    const rowMatch = html.match(/data-found="true" class="([^"]+)"/);
    expect(rowMatch).not.toBeNull();
    const rowCss = cssRulesForClasses(css, rowMatch![1]!);
    expect(rowCss).toContain("box-shadow:inset 0 0 0 1.5px");
    expect(rowCss).not.toContain("outline-offset:3px");
    expect(rowCss).toContain("scroll-margin-top:36px");

    // FieldButton uses inset outline-offset:-2px with :focus-visible (never protruding outside control bounds)
    const btnMatch = html.match(/<button[^>]*aria-label="Texture: hero\.png"[^>]*class="([^"]+)"/);
    expect(btnMatch).not.toBeNull();
    const btnCss = cssRulesForClasses(css, btnMatch![1]!);
    expect(btnCss).toContain("outline-offset:-2px");
    expect(btnCss).toContain(":focus-visible");
  });

  test("Browser interaction: Picker preserves browse scroll across zero-match search & tab clicks, restores grid scroll after ResizeObserver, and FieldButton/ReadOnlyValue recover from broken thumbnails", async () => {
    const uiDir = import.meta.dir;
    const browserDir = join(tempDir, "browser");
    const entry = join(tempDir, "browser-entry.tsx");
    await Bun.write(
      entry,
      `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { FieldButton, Picker, PictureFieldButton, ReadOnlyValue } from ${JSON.stringify(join(uiDir, "index.ts"))};
import { clearPickerMemory, readPickerMemory, writePickerMemory } from ${JSON.stringify(join(uiDir, "pickerModel.ts"))};

const VALID_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const items = Array.from({ length: 40 }, (_, i) => ({
  id: (i < 20 ? "project/" : "builtin/") + "item-" + String(i).padStart(2, "0"),
  title: "Item " + String(i).padStart(2, "0"),
  group: i < 20 ? "Project Group" : "Built-in Group",
  tab: i < 20 ? "project" : "builtin",
  tag: i < 20 ? "Project" : "Built-in",
}));
const gridItems = Array.from({ length: 30 }, (_, i) => ({
  id: "tex-" + String(i).padStart(2, "0") + ".png",
  title: "tex-" + String(i).padStart(2, "0") + ".png",
  group: "Textures",
  picture: VALID_PNG,
}));

writePickerMemory("grid:reopen", { scrollTop: 140, viewMode: "grid", zoom: 80 });

function Harness() {
  const [pic, setPic] = useState("/broken-missing.png");
  const [gridOpen, setGridOpen] = useState(false);
  const [picked, setPicked] = useState("");
  return (
    <div>
      <div id="picker-box" style={{ width: "320px", height: "420px", display: "flex", flexDirection: "column" }}>
        <Picker
          scrollMemoryKey="list:browse"
          tabs={[
            { id: "all", label: "All", count: items.length },
            { id: "project", label: "Project", count: 20 },
            { id: "builtin", label: "Built-in", count: 20 },
          ]}
          items={items}
          placeholder="Search items"
          empty="No matches"
          onPick={setPicked}
        />
      </div>
      <button id="toggle-grid" type="button" onClick={() => setGridOpen((v) => !v)}>grid</button>
      {gridOpen && (
        <div id="grid-box" style={{ width: "420px", height: "420px", display: "flex", flexDirection: "column" }}>
          <Picker
            scrollMemoryKey="grid:reopen"
            defaultViewMode="grid"
            allowGrid
            items={gridItems}
            placeholder="Search grid"
            empty="No grid items"
            onPick={setPicked}
          />
        </div>
      )}
      <div id="thumb-box" style={{ width: "260px" }}>
        <FieldButton label="Texture" shown="rooms/f9-rim.webp" picture={pic} isPath />
        <ReadOnlyValue label="Read-only texture" picture={pic} isPath>rooms/f9-rim.webp</ReadOnlyValue>
        <PictureFieldButton label="Picture" shown="f9-rim.webp" meta="1 × 1 · rooms" picture={pic} />
        <button id="fix-thumb" type="button" onClick={() => setPic(VALID_PNG)}>fix</button>
      </div>
      <div id="picked">{picked}</div>
    </div>
  );
}

window.__readPickerMemory = readPickerMemory;
window.__clearPickerMemory = clearPickerMemory;
createRoot(document.getElementById("root")).render(<Harness />);
`,
    );
    const styles = editorStyles();
    const resolveWorkspace: import("bun").BunPlugin = {
      name: "resolve-ui-browser-workspace",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("node:") || args.path.startsWith("bun:")) return undefined;
          try {
            return { path: Bun.resolveSync(args.path, uiDir) };
          } catch {
            return undefined;
          }
        });
      },
    };
    const built = await Bun.build({
      entrypoints: [entry],
      outdir: browserDir,
      naming: "bundle.js",
      target: "browser",
      plugins: [resolveWorkspace, styles.plugin],
    });
    if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
    const bundleText = await Bun.file(join(browserDir, "bundle.js")).text();
    const resetCss = await Bun.file(join(uiDir, "reset.css")).text();
    const bundleCss = await styles.css();
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bundle.js") {
          return new Response(bundleText, { headers: { "content-type": "text/javascript" } });
        }
        if (url.pathname === "/broken-missing.png") {
          return new Response("missing", { status: 404 });
        }
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}</style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    const view = await openWebView({ width: 800, height: 900 });
    try {
      await view.navigate(`http://127.0.0.1:${server.port}/`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelector('#picker-box [role="listbox"]') ? r() : setTimeout(tick, 20);
        tick();
      })`);

      // 1. Scroll deep into list, search zero-match (list unmounts), click a tab while searching, clear search -> scrollTop restores to 180!
      await view.evaluate(`(() => {
        const list = document.querySelector('#picker-box [role="listbox"]');
        list.scrollTop = 180;
        list.dispatchEvent(new Event("scroll"));
      })()`);
      await view.evaluate(`(() => {
        const input = document.querySelector('#picker-box input[aria-label="Search items"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "zzz-zero-match");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => !document.querySelector('#picker-box [role="listbox"]') ? r() : setTimeout(tick, 20);
        tick();
      })`);

      // Click `Built-in` tab while searching -> browse scrollTop must stay 180 in memory!
      await view.evaluate(`(() => {
        const tab = [...document.querySelectorAll('#picker-box [role="tab"]')].find((el) => el.textContent.includes("Built-in"));
        tab.click();
      })()`);
      const memDuringSearch = (await view.evaluate(`window.__readPickerMemory("list:browse")`)) as {
        scrollTop: number;
        activeTab?: string;
      };
      expect(memDuringSearch.scrollTop).toBe(180);
      expect(memDuringSearch.activeTab).toBe("builtin");

      // Clear search -> list remounts and restores browse scrollTop = 180
      await view.evaluate(`(() => {
        document.querySelector('#picker-box button[aria-label="Clear search"]').click();
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => {
          const list = document.querySelector('#picker-box [role="listbox"]');
          return list && list.scrollTop > 0 ? r() : setTimeout(tick, 20);
        };
        tick();
      })`);
      const restoredListScroll = await view.evaluate(
        `document.querySelector('#picker-box [role="listbox"]').scrollTop`,
      );
      expect(restoredListScroll).toBe(180);

      // 1b. Enter whitespace-only `" "`, scroll to 260, click tab -> remembered scrollTop must stay 180!
      await view.evaluate(`(() => {
        const input = document.querySelector('#picker-box input[aria-label="Search items"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, " ");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await view.evaluate(`(() => {
        const list = document.querySelector('#picker-box [role="listbox"]');
        list.scrollTop = 260;
        list.dispatchEvent(new Event("scroll"));
        const tab = [...document.querySelectorAll('#picker-box [role="tab"]')].find((el) => el.textContent.includes("All"));
        tab.click();
      })()`);
      const memDuringSpace = (await view.evaluate(`window.__readPickerMemory("list:browse")`)) as {
        scrollTop: number;
      };
      expect(memDuringSpace.scrollTop).toBe(180);
      await view.evaluate(`(() => {
        document.querySelector('#picker-box button[aria-label="Clear search"]').click();
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => {
          const list = document.querySelector('#picker-box [role="listbox"]');
          return list && list.scrollTop === 180 ? r() : setTimeout(tick, 20);
        };
        tick();
      })`);
      const restoredAfterSpace = await view.evaluate(
        `document.querySelector('#picker-box [role="listbox"]').scrollTop`,
      );
      expect(restoredAfterSpace).toBe(180);

      // 2. Open grid Picker with saved scrollTop 140 -> ResizeObserver measures 420px width (>1 column) and restores scrollTop = 140
      await view.evaluate(`document.getElementById("toggle-grid").click()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => {
          const grid = document.querySelector('#grid-box [role="grid"]');
          const row = grid?.querySelector('[role="row"]');
          return grid && row && grid.scrollTop === 140 ? r() : setTimeout(tick, 20);
        };
        tick();
      })`);
      const gridMetrics = (await view.evaluate(`(() => {
        const grid = document.querySelector('#grid-box [role="grid"]');
        const firstRow = grid.querySelector('[role="row"]');
        return {
          scrollTop: grid.scrollTop,
          firstRowCount: firstRow.querySelectorAll('[role="gridcell"], [role="option"]').length,
        };
      })()`)) as { scrollTop: number; firstRowCount: number };
      expect(gridMetrics.scrollTop).toBe(140);
      expect(gridMetrics.firstRowCount).toBeGreaterThan(1);

      // Keyboard navigation in grid moves highlight across columns and rows
      await view.evaluate(`(() => {
        const input = document.querySelector('#grid-box input[aria-label="Search grid"]');
        input.focus();
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      })()`);
      const highlightedText = await view.evaluate(
        `document.querySelector('#grid-box [data-highlighted]')?.textContent ?? ""`,
      );
      expect(highlightedText).toBe("tex-01.png");

      // 3. Broken thumbnail triggers onError -> omits <img> and shows fallback while keeping path, then valid URL recovers <img>
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelectorAll('#thumb-box [data-thumb-fallback]').length === 3 ? r() : setTimeout(tick, 20);
        tick();
      })`);
      const brokenState = (await view.evaluate(`({
        fallbacks: document.querySelectorAll('#thumb-box [data-thumb-fallback]').length,
        imgs: document.querySelectorAll('#thumb-box img').length,
        text: document.querySelector('#thumb-box').textContent,
      })`)) as { fallbacks: number; imgs: number; text: string };
      expect(brokenState.fallbacks).toBe(3);
      expect(brokenState.imgs).toBe(0);
      expect(brokenState.text).toContain("rooms/f9-rim.webp");

      await view.evaluate(`document.getElementById("fix-thumb").click()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => {
          const imgs = [...document.querySelectorAll('#thumb-box img')];
          return imgs.length === 3 && imgs.every((img) => img.complete && img.naturalWidth > 0) ? r() : setTimeout(tick, 20);
        };
        tick();
      })`);
      const recoveredState = (await view.evaluate(`({
        fallbacks: document.querySelectorAll('#thumb-box [data-thumb-fallback]').length,
        imgs: document.querySelectorAll('#thumb-box img').length,
      })`)) as { fallbacks: number; imgs: number };
      expect(recoveredState.fallbacks).toBe(0);
      expect(recoveredState.imgs).toBe(3);
    } finally {
      view.close();
      server.stop(true);
    }
  });

  test("Browser interaction: titled Dialog close button invokes onClose, closeDisabled blocks dismissal until unlocked, and Toast.Action invokes onClick", async () => {
    const uiDir = import.meta.dir;
    const browserDir = join(tempDir, "browser-dialog-toast");
    const entry = join(tempDir, "browser-dialog-toast-entry.tsx");
    await Bun.write(
      entry,
      `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { createNotices, Dialog, NoticeList, TooltipProvider } from ${JSON.stringify(join(uiDir, "index.ts"))};

const notices = createNotices();

function Harness() {
  const [open, setOpen] = useState(true);
  const [closeDisabled, setCloseDisabled] = useState(true);
  const [closedCount, setClosedCount] = useState(0);
  const [ctaClicks, setCtaClicks] = useState(0);

  return (
    <TooltipProvider>
      <div
        id="state"
        data-open={String(open)}
        data-locked={String(closeDisabled)}
        data-closed={closedCount}
        data-cta={ctaClicks}
      />
      <button
        id="push-toast"
        type="button"
        onClick={() => {
          notices.add({
            title: "Save failed",
            description: "Disk error",
            type: "error",
            actionProps: {
              children: "Retry",
              onClick: () => setCtaClicks((c) => c + 1),
            },
          });
        }}
      >
        Push
      </button>
      <Dialog
        open={open}
        titled
        closeDisabled={closeDisabled}
        closeLabel="Dismiss dialog"
        label="Confirm Action"
        onClose={() => {
          setClosedCount((c) => c + 1);
          setOpen(false);
        }}
      >
        <div>
          Body
          <button id="unlock-dialog" type="button" onClick={() => setCloseDisabled(false)}>
            Unlock
          </button>
        </div>
      </Dialog>
      <NoticeList notices={notices} label="Notices" closeLabel="Close notice" />
    </TooltipProvider>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`,
    );
    const styles = editorStyles();
    const resolveWorkspace: import("bun").BunPlugin = {
      name: "resolve-ui-dialog-toast-workspace",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("node:") || args.path.startsWith("bun:")) return undefined;
          try {
            return { path: Bun.resolveSync(args.path, uiDir) };
          } catch {
            return undefined;
          }
        });
      },
    };
    const built = await Bun.build({
      entrypoints: [entry],
      outdir: browserDir,
      naming: "bundle.js",
      target: "browser",
      plugins: [resolveWorkspace, styles.plugin],
    });
    if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
    const bundleText = await Bun.file(join(browserDir, "bundle.js")).text();
    const resetCss = await Bun.file(join(uiDir, "reset.css")).text();
    const bundleCss = await styles.css();
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bundle.js") {
          return new Response(bundleText, { headers: { "content-type": "text/javascript" } });
        }
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}</style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    const view = await openWebView({ width: 800, height: 600 });
    const evalWait = async (expr: string, label: string) => {
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        if (await view.evaluate(expr)) return;
        await Bun.sleep(20);
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };
    try {
      await view.navigate(`http://127.0.0.1:${server.port}/`);
      await evalWait(
        `Boolean(document.querySelector('button[aria-label="Dismiss dialog"]'))`,
        "close button mounted",
      );

      const lockedBtn = await view.evaluate(`(() => {
        const btn = document.querySelector('button[aria-label="Dismiss dialog"]');
        return btn ? { ariaDisabled: btn.getAttribute("aria-disabled") } : null;
      })()`);
      expect(lockedBtn).toEqual({ ariaDisabled: "true" });

      // While closeDisabled is true, Escape and close-button click keep the dialog open.
      await view.evaluate(`(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        document.querySelector('button[aria-label="Dismiss dialog"]').click();
      })()`);
      await Bun.sleep(40);
      expect(await view.evaluate(`document.getElementById("state").dataset.open`)).toBe("true");
      expect(await view.evaluate(`document.getElementById("state").dataset.closed`)).toBe("0");

      // Unlocking removes aria-disabled and allows dismissal.
      await view.evaluate(`document.getElementById("unlock-dialog").click()`);
      await evalWait(
        `(() => {
          const btn = document.querySelector('button[aria-label="Dismiss dialog"]');
          const attr = btn?.getAttribute("aria-disabled");
          return Boolean(btn && (attr == null || attr === "false") && !btn.hasAttribute("data-disabled") && !btn.disabled);
        })()`,
        "close button unlocked",
      );

      await view.evaluate(`document.querySelector('button[aria-label="Dismiss dialog"]').click()`);
      await evalWait(
        `document.getElementById("state")?.dataset.open === "false"`,
        "dialog dismissed after unlock",
      );
      expect(await view.evaluate(`document.getElementById("state").dataset.closed`)).toBe("1");

      await view.evaluate(`document.getElementById("push-toast").click()`);
      await evalWait(
        `[...document.querySelectorAll("button")].some((b) => b.textContent === "Retry")`,
        "Retry toast button rendered",
      );
      await view.evaluate(
        `[...document.querySelectorAll("button")].find((b) => b.textContent === "Retry").click()`,
      );
      expect(await view.evaluate(`document.getElementById("state").dataset.cta`)).toBe("1");
    } finally {
      view.close();
      server.stop(true);
    }
  });

  test("Tooltip popup styles enforce overflow:hidden and viewport-bounded max-height", () => {
    const {
      ui: { Tooltip, TooltipProvider },
      css,
    } = mods;
    const portalObj = BaseTooltip.Portal as unknown as {
      render: (
        props: { readonly children?: ReactNode; readonly keepMounted?: boolean },
        ref: unknown,
      ) => ReactElement | null;
    };
    const originalRender = portalObj.render;
    spies.push(
      spyOn(portalObj, "render").mockImplementation((props, ref) => {
        const tree = originalRender({ ...props, keepMounted: true }, ref);
        return tree ? cloneElement(tree, undefined, props.children) : null;
      }),
    );

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <Tooltip text="Short summary">
          <button type="button">Trigger</button>
        </Tooltip>
      </TooltipProvider>,
    );
    const popupMatch = html.match(/<div[^>]*class="([^"]+)"[^>]*>Short summary<\/div>/);
    expect(popupMatch).not.toBeNull();
    const popupCss = cssRulesForClasses(css, popupMatch![1]!);
    expect(popupCss).toContain("overflow:hidden");
    expect(popupCss).toContain("align-items:baseline");
    expect(popupCss).toContain(
      "max-width:min(320px,var(--available-width,100vw),calc(100vw - 16px))",
    );
    expect(popupCss).toContain(
      "max-height:min(280px,var(--available-height,100vh),calc(100vh - 16px))",
    );

    const hintHtml = renderToStaticMarkup(
      <TooltipProvider>
        <Tooltip text="Short summary" hint="Delete">
          <button type="button">Trigger</button>
        </Tooltip>
      </TooltipProvider>,
    );
    const hintMatch = hintHtml.match(/<span[^>]*class="([^"]+)"[^>]*>Delete<\/span>/);
    expect(hintMatch).not.toBeNull();
    const hintCss = cssRulesForClasses(css, hintMatch![1]!);
    expect(hintCss).toContain("white-space:nowrap");
    expect(hintCss).toContain("flex-shrink:0");
  });

  test("Browser interaction: Tooltip shortcut hint stays single-line nowrap and baseline-aligned alongside multi-line copy without viewport overflow", async () => {
    const uiDir = import.meta.dir;
    const browserDir = join(tempDir, "browser-tooltip-hint");
    const entry = join(tempDir, "browser-tooltip-hint-entry.tsx");
    await Bun.write(
      entry,
      `
import React from "react";
import { createRoot } from "react-dom/client";
import { applyTheme, IconButton, TooltipProvider } from ${JSON.stringify(join(uiDir, "index.ts"))};

function Harness() {
  return (
    <TooltipProvider>
      <div style={{ display: "flex", justifyContent: "flex-end", padding: "12px" }}>
        <IconButton
          icon="trash"
          label="Delete: Managed by src/tables.ts schema definition; cannot rename or delete directly; edit in src/tables.ts"
          shortcut="Delete"
          disabled
        />
        <IconButton
          icon="edit"
          label={"Rename: " + "veryLongUnbrokenIdentifierWithoutSpaces".repeat(3)}
          shortcut="F2"
          disabled
        />
      </div>
    </TooltipProvider>
  );
}

applyTheme("dark", "compact");
createRoot(document.getElementById("root")).render(<Harness />);
`,
    );
    const styles = editorStyles();
    const resolveWorkspace: import("bun").BunPlugin = {
      name: "resolve-ui-tooltip-hint-workspace",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("node:") || args.path.startsWith("bun:")) return undefined;
          try {
            return { path: Bun.resolveSync(args.path, uiDir) };
          } catch {
            return undefined;
          }
        });
      },
    };
    const built = await Bun.build({
      entrypoints: [entry],
      outdir: browserDir,
      naming: "bundle.js",
      target: "browser",
      plugins: [resolveWorkspace, styles.plugin],
    });
    if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
    const bundleText = await Bun.file(join(browserDir, "bundle.js")).text();
    const resetCss = await Bun.file(join(uiDir, "reset.css")).text();
    const bundleCss = await styles.css();
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bundle.js") {
          return new Response(bundleText, { headers: { "content-type": "text/javascript" } });
        }
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}</style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    const measureInViewport = async (
      width: number,
      height: number,
      selector = 'button[aria-label^="Delete:"]',
      expectedHint = "Delete",
    ) => {
      const view = await openWebView({ width, height, chrome: true });
      try {
        await view.navigate(`http://127.0.0.1:${server.port}/`);
        const waitFor = async <T,>(expr: string, label: string): Promise<T> => {
          const deadline = Date.now() + 12_000;
          while (Date.now() < deadline) {
            const val = (await view.evaluate(expr)) as T | null | false;
            if (val) return val;
            await Bun.sleep(20);
          }
          throw new Error(`Timed out waiting for: ${label}`);
        };

        await waitFor(
          `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
          "harness mounted",
        );
        const target = (await view.evaluate(`(() => {
          const btn = document.querySelector(${JSON.stringify(selector)});
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`)) as { x: number; y: number } | null;
        if (!target) throw new Error(`missing IconButton trigger: ${selector}`);
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: target.x,
          y: target.y,
        });

        const metrics = await waitFor<{
          popupWidth: number;
          popupLeft: number;
          popupRight: number;
          viewportWidth: number;
          textLineCount: number;
          firstTextTop: number;
          hintLineCount: number;
          hintTop: number;
          hintRight: number;
          hintWhiteSpace: string;
          hintFlexShrink: string;
        }>(
          `(() => {
            const popups = [...document.querySelectorAll('[data-open]')];
            const popup = popups.find((el) => {
              const hasText = [...el.childNodes].some(
                (n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim().length > 0,
              );
              const hint = el.querySelector(':scope > span');
              return hasText && hint?.textContent === ${JSON.stringify(expectedHint)};
            });
            if (!popup) return null;
            const hint = popup.querySelector(':scope > span');
            const textNode = [...popup.childNodes].find(
              (n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim().length > 0,
            );
            if (!hint || !hint.firstChild || !textNode) return null;
            const textRange = document.createRange();
            textRange.selectNodeContents(textNode);
            const textRects = [...textRange.getClientRects()];
            const hintRange = document.createRange();
            hintRange.selectNodeContents(hint.firstChild);
            const hintRects = [...hintRange.getClientRects()];
            const popupRect = popup.getBoundingClientRect();
            const hintRect = hint.getBoundingClientRect();
            const hintStyle = getComputedStyle(hint);
            return {
              popupWidth: popupRect.width,
              popupLeft: popupRect.left,
              popupRight: popupRect.right,
              viewportWidth: window.innerWidth,
              textLineCount: textRects.length,
              firstTextTop: textRects[0]?.top ?? 0,
              hintLineCount: hintRects.length,
              hintTop: hintRect.top,
              hintRight: hintRect.right,
              hintWhiteSpace: hintStyle.whiteSpace,
              hintFlexShrink: hintStyle.flexShrink,
            };
          })()`,
          `tooltip popup with ${expectedHint} hint`,
        );
        return metrics;
      } finally {
        view.close();
      }
    };

    try {
      const desktop = await measureInViewport(800, 400);
      expect(desktop.popupWidth).toBeLessThanOrEqual(320);
      expect(desktop.textLineCount).toBeGreaterThanOrEqual(2);
      expect(desktop.hintLineCount).toBe(1);
      expect(desktop.hintWhiteSpace).toBe("nowrap");
      expect(desktop.hintFlexShrink).toBe("0");
      expect(Math.abs(desktop.hintTop - desktop.firstTextTop)).toBeLessThanOrEqual(3);
      expect(desktop.popupLeft).toBeGreaterThanOrEqual(0);
      expect(desktop.popupRight).toBeLessThanOrEqual(desktop.viewportWidth);
      expect(desktop.hintRight).toBeLessThanOrEqual(desktop.popupRight);

      const unbroken = await measureInViewport(800, 400, 'button[aria-label^="Rename:"]', "F2");
      expect(unbroken.popupWidth).toBeLessThanOrEqual(320);
      expect(unbroken.textLineCount).toBeGreaterThanOrEqual(2);
      expect(unbroken.hintLineCount).toBe(1);
      expect(unbroken.hintWhiteSpace).toBe("nowrap");
      expect(unbroken.hintFlexShrink).toBe("0");
      expect(unbroken.hintRight).toBeLessThanOrEqual(unbroken.popupRight);

      const narrow = await measureInViewport(220, 400);
      expect(narrow.textLineCount).toBeGreaterThanOrEqual(2);
      expect(narrow.hintLineCount).toBe(1);
      expect(narrow.hintWhiteSpace).toBe("nowrap");
      expect(narrow.hintFlexShrink).toBe("0");
      expect(narrow.popupLeft).toBeGreaterThanOrEqual(0);
      expect(narrow.popupRight).toBeLessThanOrEqual(narrow.viewportWidth);
      expect(narrow.hintRight).toBeLessThanOrEqual(narrow.popupRight);
    } finally {
      server.stop(true);
    }
  });
});
