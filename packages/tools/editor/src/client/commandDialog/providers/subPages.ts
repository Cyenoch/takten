import { isObject, type ComponentType } from "@takten/scene";

import type { CodeTreeEntry } from "../../../codeRoutes";
import { isProjectPath } from "../../../ui";
import type { DarkFlavor } from "../../../ui/theme";
import { isNoiseTreePath } from "../../code/quickOpenModel";
import { groupedComponents } from "../../componentGroups";
import { t, titleText } from "../../messages";
import { COMMAND_DIALOG_MESSAGES } from "../messages";
import type {
  CommandDialogDataSource,
  CommandDialogHostActions,
  CommandItem,
  CommandItemAction,
  SubCommandPage,
} from "../types";
import { runWithVisualMode } from "./documents";

const subPageActionSet = new WeakSet<CommandItemAction>();

/** Marks a `CommandItemAction` so executing it transitions inline to a sub-page without closing the dialog. */
export function markSubPageAction<T extends CommandItemAction>(action: T): T {
  subPageActionSet.add(action);
  return action;
}

/** Returns true when `action` transitions to an inline sub-page rather than closing the dialog. */
export function isSubPageAction(action: CommandItemAction | undefined): boolean {
  return action !== undefined && subPageActionSet.has(action);
}

export interface AddComponentTabMeta {
  readonly id: "all" | "project" | "builtin";
  readonly label: string;
  readonly count: number;
}

export interface SubPageBuildResult {
  readonly items: readonly CommandItem[];
  readonly addComponentTabs?: readonly AddComponentTabMeta[];
  readonly emptyMessage?: string;
}

export interface SubPageBuildOptions {
  readonly query: string;
  readonly isSearching?: boolean;
  readonly sourceTabOverride?: "all" | "project" | "builtin";
  readonly submitError?: string | null;
}

export type CodeFilePathValidation =
  { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string };

const MAX_PROJECT_PATH_LENGTH = 1024;
const FORBIDDEN_SEGMENTS = new Set(["", ".", "..", ".git", "node_modules", "releases"]);

/** Validates a user-entered relative path for inline code file creation against length, traversal, reserved paths, and canonical collisions. */
export function validateCreateCodeFilePath(
  rawInput: string,
  tree: readonly CodeTreeEntry[],
): CodeFilePathValidation {
  const m = COMMAND_DIALOG_MESSAGES.subPages.createCodeFile;
  const trimmed = rawInput.trim();
  if (trimmed === "") {
    return { ok: false, reason: m.empty };
  }
  if (trimmed.length > MAX_PROJECT_PATH_LENGTH) {
    return { ok: false, reason: m.tooLong };
  }
  if (trimmed.startsWith("/") || trimmed.endsWith("/") || /[\\\0:]/.test(trimmed)) {
    return { ok: false, reason: m.invalidPath };
  }
  const canonical = trimmed.normalize("NFC");
  if (canonical.length > MAX_PROJECT_PATH_LENGTH) {
    return { ok: false, reason: m.tooLong };
  }
  if (!isProjectPath(canonical) || isNoiseTreePath(canonical)) {
    return { ok: false, reason: m.invalidPath };
  }
  const segs = canonical.split("/");
  if (segs[0]?.toLowerCase() === "dist") {
    return { ok: false, reason: m.invalidPath };
  }
  if (
    segs.some((seg) => FORBIDDEN_SEGMENTS.has(seg.toLowerCase()) || seg.toLowerCase() === ".takten")
  ) {
    return { ok: false, reason: m.invalidPath };
  }

  for (const entry of tree) {
    const entryCanonical = entry.path.normalize("NFC");
    // Exact NFC-canonical file/folder or parent-is-a-file collisions; host pathPolicy arbitrates volume case sensitivity (S5).
    if (
      entryCanonical === canonical ||
      entryCanonical.startsWith(`${canonical}/`) ||
      (entry.kind === "file" && canonical.startsWith(`${entryCanonical}/`))
    ) {
      return { ok: false, reason: m.alreadyExists(canonical) };
    }
  }
  return { ok: true, path: canonical };
}

function buildAddComponentSubPage(
  page: Extract<SubCommandPage, { readonly kind: "add-component" }>,
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
  options: SubPageBuildOptions,
): SubPageBuildResult {
  const m = COMMAND_DIALOG_MESSAGES;
  const open = source.openDocument;
  if (page.file !== undefined && (open.kind !== "ok" || open.file !== page.file)) {
    return { items: [], emptyMessage: m.blocked.documentChanged(page.file) };
  }
  if (open.kind !== "ok" || open.live) {
    return { items: [], emptyMessage: m.empty.noComponents };
  }

  const targetEntities = page.entityIds.flatMap((id) => open.resolved.entities.get(id) ?? []);
  if (targetEntities.length === 0) {
    return { items: [], emptyMessage: m.blocked.noEntitySelected };
  }

  const allTypes = [...source.registry.list()];
  const missingTypes: ComponentType[] = allTypes.filter((type) =>
    targetEntities.some((entity) => !Object.hasOwn(entity.components, type.name)),
  );
  const grouped = groupedComponents(source.registry, missingTypes);
  const projectCount = grouped.filter((c) => c.source === "project").length;
  const builtinCount = grouped.length - projectCount;

  const tabs: readonly AddComponentTabMeta[] = [
    { id: "all", label: m.subPages.addComponentTabs.all, count: grouped.length },
    { id: "project", label: m.subPages.addComponentTabs.project, count: projectCount },
    { id: "builtin", label: m.subPages.addComponentTabs.builtin, count: builtinCount },
  ];

  const isSearching = options.isSearching ?? options.query.trim() !== "";
  const activeTab = options.sourceTabOverride ?? page.sourceTab;
  const visible =
    isSearching || activeTab === "all"
      ? grouped
      : grouped.filter((entry) => entry.source === activeTab);

  const items: CommandItem[] = visible.map((entry) => {
    const enName = entry.type.name;
    const isProject = entry.source === "project";
    return {
      id: `addcomp:${enName}`,
      domain: "command",
      title: entry.title,
      subtitle: enName !== entry.title ? enName : undefined,
      keywords: `${enName} ${entry.title} ${entry.group} ${isProject ? "project" : "builtin"}`,
      section: entry.group,
      icon: source.getComponentIcon(entry.type),
      badge: isProject ? m.badges.project : m.badges.builtin,
      badgeTone: isProject ? "accent" : "neutral",
      primaryAction: {
        label: m.actions.addComponent,
        run: () => actions.addComponent(page.entityIds, enName, page.file),
      },
      secondaryAction: {
        label: m.actions.findComponentUsages,
        run: () => actions.showComponentUsages(enName),
      },
    };
  });

  return {
    items,
    addComponentTabs: tabs,
    emptyMessage: m.empty.noComponents,
  };
}

function buildSwitchLayoutSubPage(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): SubPageBuildResult {
  const m = COMMAND_DIALOG_MESSAGES;
  const items: CommandItem[] = source.layouts.keys.map((key) => {
    const title = source.layouts.titles[key] ?? key;
    const isCurrent = key === source.layouts.current;
    return {
      id: `sublayout:${key}`,
      domain: "command",
      title,
      subtitle: key !== title ? key : undefined,
      keywords: `${key} ${title} layout`,
      section: m.sections.subLayouts,
      icon: "layout",
      ...(isCurrent ? { badge: m.badges.current, badgeTone: "accent" as const } : {}),
      primaryAction: {
        label: m.actions.switchLayout,
        run: () => actions.useLayout(key),
      },
    };
  });

  items.push({
    id: "sublayout:restore-default",
    domain: "command",
    title: m.commands.layoutRestoreDefault,
    keywords: "reset default layout",
    section: m.sections.subLayouts,
    icon: "reset",
    primaryAction: {
      label: m.actions.execute,
      run: () => actions.restoreDefaultLayout(),
    },
  });

  return { items, emptyMessage: m.empty.noLayouts };
}

function buildCreateNewSubPage(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): SubPageBuildResult {
  const m = COMMAND_DIALOG_MESSAGES;
  const items: CommandItem[] = [];
  const hasCodeWorkspace = source.hasCodeWorkspace !== false;

  // 1. Create code file (inline drill-down via `subPage` alone).
  items.push({
    id: "create:code-file",
    domain: "command",
    title: m.commands.createCodeFile,
    keywords: "new code ts script file",
    section: m.sections.subCreateFiles,
    icon: "code",
    ...(!hasCodeWorkspace
      ? { disabled: true, disabledReason: m.blocked.unavailable }
      : { subPage: { kind: "create-code-file", initialDir: "src" } }),
    primaryAction: {
      label: m.actions.openSubPage,
    },
  });

  // 2. File kinds with creation templates (Scene, Particle, Path, Tileset, etc.).
  let hasPrefabCreate = false;
  for (const kind of source.fileKinds) {
    if (kind.files === ".prefab" && kind.create?.templates?.length) {
      hasPrefabCreate = true;
    }
    const templates = kind.create?.templates ?? [];
    for (const template of templates) {
      const which = templates.length > 1 ? template.title : null;
      items.push({
        id: `create:kind:${String(kind.files)}:${template.title}`,
        domain: "command",
        title: t.files.create(kind.title, which),
        keywords: `${kind.title} ${template.title} ${String(kind.files)} new create`,
        section: m.sections.subCreateFiles,
        icon: kind.icon,
        primaryAction: {
          label: m.actions.createFile,
          run: () => actions.createFileFromKind(kind, template),
        },
      });
    }
  }

  // 3. Ensure `New Prefab` is always available even if `.prefab` FileKind lacks `create`.
  if (!hasPrefabCreate) {
    items.push({
      id: "create:prefab",
      domain: "command",
      title: m.commands.createPrefab,
      keywords: "new prefab",
      section: m.sections.subCreateFiles,
      icon: "prefab",
      primaryAction: {
        label: m.actions.createFile,
        run: () => actions.createPrefab(),
      },
    });
  }

  // 4. Entity presets in active editable scene/prefab.
  const canCreateEntity = source.openDocument.kind === "ok" && !source.openDocument.live;
  const blockedReason = !canCreateEntity
    ? source.openDocument.kind === "ok" && source.openDocument.live
      ? m.blocked.liveRunning
      : m.blocked.noEditableDocument
    : null;
  for (const preset of source.registry.presets()) {
    const label = titleText(preset.title, preset.id);
    items.push({
      id: `create:preset:${preset.id}`,
      domain: "command",
      title: t.action.createPreset(label),
      subtitle: preset.id,
      keywords: `${preset.id} ${label} ${Object.keys(preset.components).join(" ")} preset entity`,
      section: m.sections.subCreateEntities,
      icon: source.getEntityIcon(preset.components),
      ...(blockedReason !== null ? { disabled: true, disabledReason: blockedReason } : {}),
      primaryAction: {
        label: m.actions.execute,
        run: () => actions.createEntityFromPreset(preset.id),
      },
    });
  }

  return { items };
}

function resolvePathWithInitialDir(raw: string, initialDir: string): string {
  const dir = initialDir.trim().replace(/^\/+|\/+$/g, "");
  if (
    dir === "" ||
    raw.includes("/") ||
    raw.startsWith("/") ||
    raw === "." ||
    raw === ".." ||
    /[\\\0:]/.test(raw)
  ) {
    return raw;
  }
  return `${dir}/${raw}`;
}

function buildCreateCodeFileSubPage(
  page: Extract<SubCommandPage, { readonly kind: "create-code-file" }>,
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
  options: SubPageBuildOptions,
): SubPageBuildResult {
  const m = COMMAND_DIALOG_MESSAGES;
  if (source.hasCodeWorkspace === false) {
    return {
      items: [
        {
          id: "create-code-file:unavailable",
          domain: "codeFile",
          title: m.blocked.unavailable,
          section: m.sections.subCreateCodeFile,
          icon: "problem",
          disabled: true,
          disabledReason: m.blocked.unavailable,
          prefiltered: true,
        },
      ],
    };
  }
  const raw = options.query.trim();
  if (raw === "") {
    const cleanDir = page.initialDir.trim().replace(/^\/+|\/+$/g, "");
    return {
      items: [
        {
          id: "create-code-file:hint",
          domain: "codeFile",
          title:
            cleanDir !== ""
              ? m.subPages.createCodeFile.promptHintWithDir(cleanDir)
              : m.subPages.createCodeFile.promptHint,
          section: m.sections.subCreateCodeFile,
          icon: "code",
          disabled: true,
          prefiltered: true,
        },
      ],
    };
  }

  const candidate = resolvePathWithInitialDir(raw, page.initialDir);
  const validation = validateCreateCodeFilePath(candidate, source.codeTree);
  if (!validation.ok) {
    return {
      items: [
        {
          id: "create-code-file:invalid",
          domain: "codeFile",
          title: candidate,
          subtitle: validation.reason,
          section: m.sections.subCreateCodeFile,
          icon: "problem",
          badge: m.badges.error,
          badgeTone: "error",
          disabled: true,
          disabledReason: validation.reason,
          prefiltered: true,
        },
      ],
    };
  }

  const submitErr = options.submitError ?? null;
  return {
    items: [
      {
        id: `create-code-file:confirm:${validation.path}`,
        domain: "codeFile",
        title: m.subPages.createCodeFile.createLabel(validation.path),
        subtitle:
          submitErr !== null ? m.subPages.createCodeFile.createFailed(submitErr) : validation.path,
        section: m.sections.subCreateCodeFile,
        icon: submitErr !== null ? "problem" : "plus",
        ...(submitErr !== null ? { badge: m.badges.error, badgeTone: "error" as const } : {}),
        prefiltered: true,
        primaryAction: {
          label: submitErr !== null ? m.actions.retry : m.actions.createFile,
          run: () => actions.createCodeFile(validation.path),
        },
      },
    ],
  };
}

function buildPanelActionsSubPage(
  page: Extract<SubCommandPage, { readonly kind: "panel-actions" }>,
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): SubPageBuildResult {
  const m = COMMAND_DIALOG_MESSAGES;
  const panel = source.panels.find((p) => p.id === page.panelId);
  const items: CommandItem[] = [];

  if (panel) {
    items.push({
      id: `panelact:${panel.id}:open`,
      domain: "panel",
      title: m.commands.openPanel(panel.title),
      section: m.sections.subPanelActions,
      icon: panel.icon,
      primaryAction: {
        label: m.actions.openPanel,
        transfersFocus: true,
        run: () => actions.openAndFocusPanel(panel.id),
      },
    });
  }

  for (const entry of actions.getPanelActions(page.panelId)) {
    items.push({
      id: `panelact:${page.panelId}:${entry.id}`,
      domain: "panel",
      title: entry.title,
      section: m.sections.subPanelActions,
      icon: entry.icon ?? panel?.icon ?? "layout",
      ...(entry.disabled === true ? { disabled: true } : {}),
      primaryAction: {
        label: m.actions.execute,
        run: () => entry.run(),
      },
    });
  }

  return { items };
}

function buildEntityCodeSubPage(
  page: Extract<SubCommandPage, { readonly kind: "entity-code" }>,
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): SubPageBuildResult {
  const m = COMMAND_DIALOG_MESSAGES;
  const open = source.openDocument;
  if (page.file !== undefined && (open.kind !== "ok" || open.file !== page.file)) {
    return { items: [], emptyMessage: m.blocked.documentChanged(page.file) };
  }
  if (open.kind !== "ok") {
    return { items: [], emptyMessage: m.empty.noEntityComponents };
  }
  const entity = open.resolved.entities.get(page.entityId);
  if (!entity) {
    return { items: [], emptyMessage: m.blocked.noEntitySelected };
  }
  const types: ComponentType[] = Object.keys(entity.components).flatMap((name) => {
    const type = source.registry.get(name);
    return type ? [type] : [];
  });
  const grouped = groupedComponents(source.registry, types);

  const items: CommandItem[] = grouped.map((entry) => {
    const enName = entry.type.name;
    const isProject = entry.source === "project";
    return {
      id: `entitycode:${page.entityId}:${enName}`,
      domain: "codeFile",
      title: entry.title,
      subtitle: enName !== entry.title ? enName : entry.group,
      keywords: `${enName} ${entry.title} ${entry.group}`,
      section: m.sections.subEntityComponents,
      icon: source.getComponentIcon(entry.type),
      badge: isProject ? m.badges.project : m.badges.builtin,
      badgeTone: isProject ? "accent" : "neutral",
      primaryAction: {
        label: m.actions.goToDefinition,
        transfersFocus: true,
        run: (ctx) =>
          actions.openComponentDefinition(enName, ctx?.signal ? { signal: ctx.signal } : undefined),
      },
      secondaryAction: {
        label: m.actions.findComponentUsages,
        transfersFocus: true,
        run: () => actions.showComponentUsages(enName),
      },
    };
  });

  return { items, emptyMessage: m.empty.noEntityComponents };
}

function buildOpenTablesSubPage(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): SubPageBuildResult {
  const m = COMMAND_DIALOG_MESSAGES;
  const items: CommandItem[] = source.contentMeta.tables.map((table) => {
    const raw = source.dataMap.get(table.file);
    const count = isObject(raw) ? Object.keys(raw).length : undefined;
    return {
      id: `subtable:${table.file}`,
      domain: "table",
      tabularKind: "file",
      title: table.name,
      subtitle: count !== undefined ? `${table.file} · ${count}` : table.file,
      path: table.file,
      keywords: `${table.name} ${table.file}`,
      section: m.sections.tables,
      icon: "grid",
      primaryAction: {
        label: m.actions.open,
        transfersFocus: true,
        run: (ctx) =>
          runWithVisualMode(actions, () =>
            actions.openDocument(table.file, ctx?.signal ? { signal: ctx.signal } : undefined),
          ),
      },
      secondaryAction: {
        label: m.actions.viewSource,
        transfersFocus: true,
        run: (ctx) =>
          actions.openCodeLocation(
            { file: table.file },
            ctx?.signal ? { signal: ctx.signal } : undefined,
          ),
      },
    };
  });
  return { items, emptyMessage: m.empty.noTables };
}

function buildOpenI18nSubPage(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): SubPageBuildResult {
  const m = COMMAND_DIALOG_MESSAGES;
  const { i18n } = source.contentMeta;
  if (i18n === null) return { items: [], emptyMessage: m.empty.noI18n };

  const entries: Array<{
    readonly file: string;
    readonly label: string;
    readonly isSource: boolean;
  }> = [{ file: i18n.sourceFile, label: i18n.source, isSource: true }];
  for (const locale of i18n.locales) {
    const file = i18n.files[locale];
    if (file && file !== i18n.sourceFile) {
      entries.push({ file, label: locale, isSource: false });
    }
  }
  for (const [target, overlays] of Object.entries(i18n.targetOverlays)) {
    for (const [locale, file] of Object.entries(overlays)) {
      if (file) entries.push({ file, label: `${target} · ${locale}`, isSource: false });
    }
  }

  const items: CommandItem[] = entries.map((entry) => ({
    id: `subi18n:${entry.file}`,
    domain: "i18n",
    tabularKind: "file",
    title: entry.file,
    subtitle: entry.label,
    path: entry.file,
    keywords: `${entry.file} ${entry.label}`,
    section: m.sections.i18n,
    icon: "text",
    ...(entry.isSource ? { badge: m.badges.entry, badgeTone: "accent" as const } : {}),
    primaryAction: {
      label: m.actions.open,
      transfersFocus: true,
      run: (ctx) =>
        runWithVisualMode(actions, () =>
          actions.openDocument(entry.file, ctx?.signal ? { signal: ctx.signal } : undefined),
        ),
    },
    secondaryAction: {
      label: m.actions.viewSource,
      transfersFocus: true,
      run: (ctx) =>
        actions.openCodeLocation(
          { file: entry.file },
          ctx?.signal ? { signal: ctx.signal } : undefined,
        ),
    },
  }));

  return { items, emptyMessage: m.empty.noI18n };
}

function buildOpenParticlesSubPage(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): SubPageBuildResult {
  const m = COMMAND_DIALOG_MESSAGES;
  const items: CommandItem[] = source.particleFiles.map((file) => {
    const base = file.slice(file.lastIndexOf("/") + 1);
    return {
      id: `subparticle:${file}`,
      domain: "asset",
      title: base,
      subtitle: file,
      path: file,
      keywords: `${file} ${base} particle`,
      section: m.sections.particles,
      icon: "particles",
      primaryAction: {
        label: m.actions.open,
        transfersFocus: true,
        run: (ctx) =>
          runWithVisualMode(actions, () =>
            actions.openDocument(file, ctx?.signal ? { signal: ctx.signal } : undefined),
          ),
      },
      secondaryAction: {
        label: m.actions.revealInAssets,
        run: () => actions.focusAsset(file),
      },
    };
  });
  return { items, emptyMessage: m.empty.noParticles };
}

function buildThemeAppearanceSubPage(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): SubPageBuildResult {
  const m = COMMAND_DIALOG_MESSAGES;
  const disabled = source.hasShell === false;
  const activeDarkFlavor = source.darkFlavor ?? "mocha";
  const schemes: readonly {
    readonly value: "system" | "light" | "dark";
    readonly title: string;
  }[] = [
    { value: "system", title: m.commands.schemeSystem },
    { value: "light", title: m.commands.schemeLight },
    { value: "dark", title: m.commands.schemeDark },
  ];
  const darkFlavors: readonly {
    readonly value: DarkFlavor;
    readonly title: string;
  }[] = [
    { value: "mocha", title: m.commands.darkFlavorMocha },
    { value: "macchiato", title: m.commands.darkFlavorMacchiato },
    { value: "frappe", title: m.commands.darkFlavorFrappe },
  ];
  const densities: readonly { readonly value: "compact" | "roomy"; readonly title: string }[] = [
    { value: "compact", title: m.commands.densityCompact },
    { value: "roomy", title: m.commands.densityRoomy },
  ];

  const items: CommandItem[] = [
    ...schemes.map((s): CommandItem => ({
      id: `appearance:scheme:${s.value}`,
      domain: "command",
      title: s.title,
      keywords: `scheme theme ${s.value}`,
      section: m.sections.subAppearanceScheme,
      icon: "theme",
      ...(disabled ? { disabled: true, disabledReason: m.blocked.unavailable } : {}),
      ...(source.scheme === s.value
        ? { badge: m.badges.current, badgeTone: "accent" as const }
        : {}),
      primaryAction: {
        label: m.actions.applyAppearance,
        run: () => actions.setAppearance({ scheme: s.value }),
      },
    })),
    ...darkFlavors.map((f): CommandItem => ({
      id: `appearance:darkFlavor:${f.value}`,
      domain: "command",
      title: f.title,
      keywords: `dark flavor theme catppuccin ${f.value}`,
      section: m.sections.subAppearanceDarkFlavor,
      icon: "theme",
      ...(disabled ? { disabled: true, disabledReason: m.blocked.unavailable } : {}),
      ...(activeDarkFlavor === f.value
        ? { badge: m.badges.current, badgeTone: "accent" as const }
        : {}),
      primaryAction: {
        label: m.actions.applyAppearance,
        run: () => actions.setAppearance({ darkFlavor: f.value }),
      },
    })),
    ...densities.map((d): CommandItem => ({
      id: `appearance:density:${d.value}`,
      domain: "command",
      title: d.title,
      keywords: `density spacing ${d.value}`,
      section: m.sections.subAppearanceDensity,
      icon: "settings",
      ...(disabled ? { disabled: true, disabledReason: m.blocked.unavailable } : {}),
      ...(source.density === d.value
        ? { badge: m.badges.current, badgeTone: "accent" as const }
        : {}),
      primaryAction: {
        label: m.actions.applyAppearance,
        run: () => actions.setAppearance({ density: d.value }),
      },
    })),
  ];

  return { items };
}

/** Builds items and optional sub-tab metadata for all 10 inline drill-down sub-pages. */
export function buildSubPageItems(
  page: SubCommandPage,
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
  options: SubPageBuildOptions,
): SubPageBuildResult {
  switch (page.kind) {
    case "add-component":
      return buildAddComponentSubPage(page, source, actions, options);
    case "switch-layout":
      return buildSwitchLayoutSubPage(source, actions);
    case "create-new":
      return buildCreateNewSubPage(source, actions);
    case "create-code-file":
      return buildCreateCodeFileSubPage(page, source, actions, options);
    case "panel-actions":
      return buildPanelActionsSubPage(page, source, actions);
    case "entity-code":
      return buildEntityCodeSubPage(page, source, actions);
    case "open-tables":
      return buildOpenTablesSubPage(source, actions);
    case "open-i18n":
      return buildOpenI18nSubPage(source, actions);
    case "open-particles":
      return buildOpenParticlesSubPage(source, actions);
    case "theme-appearance":
      return buildThemeAppearanceSubPage(source, actions);
  }
}
