/**
 * Search aliases for editor panels, document views, layouts,
 * play/time-travel, viewport/transform tools, theme, desktop, and entity actions.
 */
export const BUILTIN_ALIASES: Readonly<Record<string, string>> = {
  // Dock panels & services drawer
  "panel.entities": "entities hierarchy scene tree",
  "panel.components": "inspector properties components",
  "panel.assets": "assets content browser media textures",
  "panel.files": "files explorer workspace directory tree",
  "panel.search": "search find in files grep global",
  "panel.git": "git source control diff scm",
  "panel.problems": "problems diagnostics errors warnings",
  "panel.console": "console logs output terminal",
  "panel.performance": "performance profiler fps frame debugger",
  "panel.history": "history undo timeline",
  "panel.tasks": "tasks jobs build sync background",
  "panel.sandbox": "sandbox multiplayer devtools live",
  "panel.animation": "animation timeline clip keyframe",
  "panel.tilemap": "tilemap tiles brush",
  "panel.wfc": "wfc procedural wave function",
  "panel.services": "services docker local backend drawer",
  "panel.viewport": "viewport canvas scene",
  "panel.play": "play controls toolbar",

  // Center document views & mode switches
  "view.tables": "tables spreadsheet data",
  "view.i18n": "i18n localization catalog messages",
  "view.particles": "particles effect vfx",
  "view.toVisual": "scene visual viewport canvas",
  "view.toCode": "code editor monaco workspace",
  "view.toggleCode": "toggle code visual switch workspace",

  // Layout commands
  "layout.switch": "layout preset workspace",
  "layout.restoreDefault": "reset default layout",
  "layout.restore": "restore preset layout",
  "layout.save": "save layout preset",
  "layout.delete": "delete remove layout",
  "layout.undo": "undo layout",
  "layout.next": "next panel region focus",
  "layout.previous": "previous panel region focus",
  "layout.toggle.left": "toggle fold collapse expand left sidebar panel",
  "layout.toggle.right": "toggle fold collapse expand right inspector panel",
  "layout.toggle.bottom": "toggle fold collapse expand bottom panel",

  // Document, project, navigation & search
  save: "save write",
  saveAll: "save all",
  undo: "undo",
  redo: "redo",
  discardUndo: "discard undo clear history",
  "create.new": "new create scene prefab script file",
  "project.reload": "reload refresh project workspace",
  "navigate.back": "back history previous",
  "navigate.forward": "forward history next",
  "code.search": "search in files find grep",
  "code.quickOpen": "quick open file goto",
  find: "find search",
  selectAll: "select all",
  selectNone: "deselect clear selection",

  // Play & time-travel
  "play.toggle": "play stop run preview",
  "play.fromStart": "play from start entry first scene",
  "play.restart": "restart play rerun",
  "play.pause": "pause resume replay watch retry 回放 暂停 继续",
  "play.first": "home beginning 首步 开头",
  "play.last": "end tail 末尾 最后",
  "play.stepBackward": "back previous step 后退",
  "play.takeOver": "take over attempt branch 接管 尝试",
  "play.returnToOriginal": "return original recording 返回原录制",
  "play.returnToLive": "return live tail 返回实时",
  "play.step": "step frame single",
  "play.exportRepro": "export repro recording bug",
  "play.toggleRunEnv": "sandbox live dev network env",
  "play.writeBack": "write back apply runtime edits",
  "play.pushOutMtv": "push out mtv overlap separation",

  // Viewport & transform tools
  "tool.select": "select rect frame bounds tool",
  "tool.move": "move translate position gizmo",
  "tool.rotate": "rotate angle gizmo",
  "tool.scale": "scale resize gizmo",
  "tool.anchor": "anchor pivot tool",
  "tool.paths": "paths spline curve tool",
  "tool.tiles": "tiles tilemap brush tool",
  "tool.wfc": "wfc procedural tool",
  "viewport.frame": "frame focus center camera selection",
  "viewport.resetZoom": "reset zoom 100% camera",
  "viewport.grid": "grid toggle show hide",
  "viewport.snap": "snap grid magnet",
  "viewport.lighting": "lighting lights toggle show hide",

  // Theme & desktop
  "appearance.toggleTheme": "theme dark light appearance color scheme",
  "appearance.menu": "appearance theme density compact roomy",
  "desktop.revealProject": "finder explorer reveal show folder",
  "desktop.revealActiveFile": "finder explorer reveal current file",
  "desktop.openLauncher": "launcher projects home",
  "desktop.openProject": "open project folder",
  "window.closeTab": "close tab",
  "window.closeWindow": "close window",

  // Contextual entity actions
  "entity.addComponent": "add component attach",
  "entity.componentCode": "component code definition usages references",
  "entity.viewSource": "view source json scene",
  duplicate: "duplicate clone entity",
  rename: "rename entity",
  delete: "delete remove trash entity",
  cut: "cut entity",
  copy: "copy entity",
  paste: "paste entity",
  openPrefab: "open prefab source",
  extract: "extract prefab",
  makeLocal: "make local unlink prefab",
};

/** Returns search aliases for a command or panel, or `""` when none exist. */
export function lookupBuiltinAliases(id: string, aliasKey?: string): string {
  if (aliasKey !== undefined && Object.hasOwn(BUILTIN_ALIASES, aliasKey)) {
    return BUILTIN_ALIASES[aliasKey]!;
  }
  return Object.hasOwn(BUILTIN_ALIASES, id) ? BUILTIN_ALIASES[id]! : "";
}
