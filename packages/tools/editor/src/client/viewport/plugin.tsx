import type { ModelDescriptor3D } from "@takten/assets";
import type { ModelSample3D } from "@takten/graphics3d";
import { logger } from "@takten/log";
import type { Vec2, Vec3 } from "@takten/math";
import { renderDebugModes, type RenderDebugMode, type DebugDraw } from "@takten/render";
import { UiApi } from "@takten/ui";
import { definePlugin } from "@takten/tools-host/plugins";
import * as stylex from "@stylexjs/stylex";
import { Effect, Layer } from "effect";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type RefObject,
} from "react";

import {
  Button,
  ColorInput,
  dragValue,
  FieldRow,
  Icon,
  IconButton,
  isComposing,
  Menu,
  MenuAt,
  MenuChoice,
  MenuItems,
  MenuSeparator,
  NumberField,
  ScrollFade,
  Select,
  Slider,
  Separator,
  shared,
  Toolbar,
} from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import type { WheelBehavior } from "../../ui/zoom";
import { draggedFilesOver, takeFiles } from "../assets/drag";
import { canPlace, computePlacementLayout, placeFiles } from "../assets/files";
import type { ConsoleLog } from "../console/log";
import { ViewportContextMenu, type ViewportMenuTarget } from "../contextMenu";
import { EditorServiceKey, type EditorService } from "../editor";
import { useDocument, useEditor, useExtensions, useSession, useUi } from "../hooks";
import { imageSize } from "../imageSize";
import { focusPanel } from "../layout/actions";
import type { WorkspaceState } from "../layout/workspace";
import { t } from "../messages";
import { PlayDebugControls, PlayServiceKey, type PlayService } from "../play/plugin";
import type { PlayRun } from "../play/run";
import { pickUiNodeAt, syncUiDebugTargets } from "../../plugins/uiInspector/overlay";
import { shortcutLabel } from "../shortcuts";
import { Store, useStore } from "../store";
import { entityName, instanceRoots } from "../tree";
import { EditCamera } from "./camera";
import { drawPlacementGhost } from "./draw";
import { EditView } from "./editView";
import { frameHandles } from "./frameHandles";
import { DragHudPill, ViewportStatusHud } from "./hud";
import { modelChoices } from "./modelChoices";
import { NavigationPreview, PlayNavigation } from "./navigationPanel";
import type { SpatialPlace, SpatialView } from "./spatialView";
import type { TerrainBrush } from "./terrainBrush";
import { Values } from "./values";
import { CollisionReview } from "./collisionReview";
import { LightReview } from "./lightReview";

declare const ENGINE_GRAPHICS3D: boolean;

/** What can be switched on and off in the edit view. */
const SWITCHES = [
  { name: "lighting", icon: "light", shortcut: "Shift+L" },
  { name: "ui", icon: "window", shortcut: "Shift+U" },
  { name: "grid", icon: "grid", shortcut: "G" },
  { name: "snap", icon: "snap", shortcut: "S" },
] as const;

const switchesOf = ({ registry }: EditorService) =>
  SWITCHES.filter(({ name }) => name !== "lighting" || registry.get("AmbientLight2D"));

const GRID_SIZES = [1, 4, 8, 16, 32, 64].map((value) => ({
  value,
  title: `${value} px`,
}));
const ZOOMS = [0.1, 0.25, 0.5, 1, 2, 4];
const ZOOM_STEP_FACTOR = 1.25;
const WHEEL_PREF_KEY = "takten-editor.wheelBehavior";

function readWheelBehavior(): WheelBehavior {
  try {
    return globalThis.localStorage?.getItem(WHEEL_PREF_KEY) === "pan" ? "pan" : "zoom";
  } catch {
    return "zoom";
  }
}

function writeWheelBehavior(behavior: WheelBehavior): void {
  try {
    globalThis.localStorage?.setItem(WHEEL_PREF_KEY, behavior);
  } catch {
    // Ignore storage unavailability in tests or restricted contexts.
  }
}

type WheelStore = Store<{ readonly behavior: WheelBehavior }>;

const styles = stylex.create({
  fill: { position: "absolute", inset: 0, overflow: "hidden" },
  edit: { backgroundColor: color.canvas },
  workspace: { display: "flex", flexDirection: "column" },
  gameHost: {
    position: "relative",
    flex: "1 1 auto",
    minHeight: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#000",
    visibility: "hidden",
  },
  game: { position: "relative", backgroundColor: "#000", overflow: "hidden" },
  gameFill: { width: "100%", height: "100%" },
  visible: { visibility: "inherit" },
  pinnedBanner: {
    position: "absolute",
    top: space.l,
    right: space.l,
    maxWidth: "calc(100% - 150px)",
    display: "inline-flex",
    alignItems: "center",
    gap: space.m,
    paddingInline: space.l,
    paddingBlock: space.xs,
    borderRadius: radius.panel,
    backgroundColor: color.panel,
    boxShadow: color.shadow,
    fontSize: size.small,
    fontWeight: font.strong,
    color: color.ink,
    whiteSpace: "nowrap",
    zIndex: 4,
  },
  uiPickOverlay: {
    cursor: "crosshair",
  },
  /** What is dragged would be put here. */
  drop: {
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: color.accent,
    borderRadius: radius.panel,
    pointerEvents: "none",
  },
  bar: {
    position: "absolute",
    top: space.l,
    padding: space.xs,
    borderRadius: radius.panel,
    backgroundColor: color.panel,
    boxShadow: color.shadow,
  },
  preview: {
    display: "flex",
    flexDirection: "column",
    gap: space.s,
    padding: space.m,
    width: 280,
    top: "auto",
    bottom: space.l,
  },
  shot: {
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    columnGap: space.l,
    rowGap: space.s,
    margin: 0,
    padding: space.m,
    top: 56,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
    pointerEvents: "none",
  },
  shotValue: { margin: 0, textAlign: "end", overflowWrap: "anywhere" },
  previewRow: { display: "flex", alignItems: "center", gap: space.m, fontSize: size.small },
  previewClip: { display: "flex", flexDirection: "column", gap: space.xs },
  spatialPanel: { display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: space.xs },
  spatialBar: { flexWrap: "wrap" },
  brushOptions: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: space.l,
    maxWidth: "100%",
    paddingInline: space.s,
  },
  brushModes: { display: "flex", flexWrap: "wrap", gap: space.xs },
  brushMode: { paddingInline: space.m },
  brushColor: { width: 108 },
  readout: { textAlign: "end", minWidth: "6ch" },
  selection: { top: "auto", bottom: space.l },
  prefab: { color: color.prefab },
  /** At the edge, so that tools which come and go do not move the others. */
  from: (left: number, right: number) => ({
    insetInlineStart: left,
    maxWidth: `calc(100% - ${left + right}px)`,
  }),
  grid: { width: 74, backgroundColor: { default: "transparent", ":hover": color.hover } },
  zoom: { minWidth: 66, paddingInline: space.m, justifyContent: "space-between" },
  note: {
    position: "absolute",
    inset: 0,
    display: "grid",
    placeItems: "center",
    color: color.muted,
    pointerEvents: "none",
  },
  fatalWrap: {
    position: "absolute",
    inset: 0,
    display: "grid",
    placeItems: "center",
    padding: space.xl,
    pointerEvents: "none",
  },
  fatalCard: {
    pointerEvents: "auto",
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    width: "min(480px, 100%)",
    maxHeight: "65%",
    padding: space.xl,
    borderRadius: radius.panel,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.line,
    backgroundColor: color.raised,
    boxShadow: color.shadow,
    color: color.ink,
  },
  fatalHeader: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    fontWeight: font.strong,
    fontSize: size.text,
  },
  fatalIcon: { color: color.error, flexShrink: 0 },
  fatalActions: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    justifyContent: "flex-end",
  },
  fatalChip: {
    position: "absolute",
    bottom: space.l,
    insetInlineEnd: space.l,
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    padding: space.xs,
    borderRadius: radius.panel,
    backgroundColor: color.panel,
    boxShadow: color.shadow,
  },
  problemScroll: {
    flex: "1 1 auto",
    minHeight: 0,
    maxHeight: 180,
    padding: space.m,
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.line,
    backgroundColor: color.frame,
    color: color.error,
    fontFamily: font.code,
    fontSize: size.small,
    overflow: "auto",
    whiteSpace: "pre-wrap",
    userSelect: "text",
    cursor: "text",
  },
});

const viewportLog = logger("editor");

const TOOLBAR_EDGE_GAP = 8;
const isMac = /Mac|iP(?:hone|ad|od)/.test(globalThis.navigator?.platform ?? "");

/** Snaps a world coordinate to the active grid when snapping is enabled and Mod is not held. */
export function snapPlacementPoint(raw: Vec2, snap: boolean, gridSize: number, mod = false): Vec2 {
  if (snap && !mod && gridSize > 0) {
    return {
      x: Math.round(raw.x / gridSize) * gridSize,
      y: Math.round(raw.y / gridSize) * gridSize,
    };
  }
  return { x: Math.round(raw.x), y: Math.round(raw.y) };
}

interface ActiveDropPreview {
  readonly token: number;
  readonly view: EditView;
  readonly files: readonly string[];
  readonly at: Vec2;
  overlay: (draw: DebugDraw) => void;
}

const sameFiles = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((file, index) => file === b[index]);

/**
 * Manages the active drop preview state with a monotonic drag token and viewport ownership so
 * late image decodes only update dimensions for the active drag at its latest snapped point,
 * and concurrent external drops keep their own immutable target coordinates and document identity.
 */
export function createDropPreviewController(
  editor: EditorService,
  options: {
    readonly loadImageSize?: (
      url: string,
    ) => Promise<{ readonly width: number; readonly height: number } | null>;
    readonly onActiveChange?: (active: boolean) => void;
  } = {},
) {
  const loadSize = options.loadImageSize ?? imageSize;
  const imageSizes = new Map<string, { readonly width: number; readonly height: number }>();
  const inFlight = new Set<string>();
  const failedImages = new Set<string>();
  let currentView: EditView | null = null;
  let active: ActiveDropPreview | null = null;
  let nextToken = 0;

  const setActiveFlag = (next: boolean) => options.onActiveChange?.(next);

  const syncDropCursor = (view: EditView, world: Vec2 | null, screen: Vec2 | null) => {
    const target = view as EditView & {
      setDropCursor?: (world: Vec2 | null, screen: Vec2 | null) => void;
    };
    if (target.setDropCursor) target.setDropCursor(world, screen);
    else target.cursor?.set({ world, screen });
  };

  const applyOverlay = (preview: ActiveDropPreview) => {
    const layout = computePlacementLayout(editor, preview.files, preview.at, imageSizes);
    const nextOverlay = (draw: DebugDraw) => drawPlacementGhost(draw, preview.view, layout);
    preview.overlay = nextOverlay;
    preview.view.overlay = nextOverlay;
  };

  const clear = () => {
    nextToken++;
    if (active) {
      if (active.view.overlay === active.overlay) active.view.overlay = null;
      syncDropCursor(active.view, null, null);
      active = null;
    }
    setActiveFlag(false);
  };

  const setView = (view: EditView | null) => {
    if (currentView === view) return;
    clear();
    currentView = view;
  };

  const update = (files: readonly string[], at: Vec2, screen: Vec2 | null) => {
    const view = currentView;
    if (!view || files.length === 0) {
      clear();
      return;
    }
    const token =
      active && active.view === view && sameFiles(active.files, files) ? active.token : ++nextToken;
    const preview: ActiveDropPreview = {
      token,
      view,
      files: [...files],
      at,
      overlay: active?.overlay ?? (() => {}),
    };
    active = preview;
    syncDropCursor(view, at, screen);
    applyOverlay(preview);
    setActiveFlag(true);

    for (const file of files) {
      const assetPath = editor.assetPathOf(file);
      if (!editor.kindOf(file)?.isPicture || assetPath === null) continue;
      if (imageSizes.has(assetPath) || inFlight.has(assetPath) || failedImages.has(assetPath)) {
        continue;
      }
      inFlight.add(assetPath);
      void loadSize(editor.assetUrl(assetPath)).then(
        (loaded) => {
          inFlight.delete(assetPath);
          if (!loaded) return;
          imageSizes.set(assetPath, loaded);
          if (active && active.token === token && active.view === currentView) {
            applyOverlay(active);
          }
        },
        (error: unknown) => {
          inFlight.delete(assetPath);
          failedImages.add(assetPath);
          editor.report?.(error);
        },
      );
    }
  };

  const snappedAt = (view: EditView, event: DragEvent): Vec2 => {
    const raw = view.worldAt({ clientX: event.clientX, clientY: event.clientY });
    const { snap, gridSize } = editor.viewport.state;
    const mod = isMac ? event.metaKey : event.ctrlKey;
    return snapPlacementPoint(raw, snap, gridSize, mod);
  };

  const canDropModel = (files: readonly string[]) =>
    files.length === 1 && editor.kindOf(files[0]!)?.asset === "model3d" && canPlace(editor, files);
  const canDropPlanar = (files: readonly string[]) =>
    canPlace(editor, files) && !files.some((file) => editor.kindOf(file)?.asset === "model3d");

  const dragOver = (
    event: DragEvent,
    containerRect?: { readonly left: number; readonly top: number } | null,
  ) => {
    const view = currentView;
    if (view?.spatial && !view.planar) {
      clear();
      if (view.spatial.placement(event)) {
        setActiveFlag(!!draggedFilesOver(event, canDropModel));
      }
      return;
    }
    const files = view ? draggedFilesOver(event, canDropPlanar) : null;
    if (!view || !files) {
      clear();
      return;
    }
    const at = snappedAt(view, event);
    const screen = containerRect
      ? { x: event.clientX - containerRect.left, y: event.clientY - containerRect.top }
      : null;
    update(files, at, screen);
  };

  const drop = (event: DragEvent): boolean => {
    const view = currentView;
    clear();
    if (!view) return false;
    const targetFile = editor.document.kind === "ok" ? editor.document.file : null;
    if (targetFile === null) return false;
    if (view.spatial && !view.planar) {
      const spatialAt = view.spatial.placement(event);
      if (!spatialAt) return false;
      return takeFiles(
        event,
        canDropModel,
        (files) => {
          if (currentView !== view || view.spatial?.settings.state.mode !== "3d") return;
          if (editor.document.kind !== "ok" || editor.document.file !== targetFile) return;
          void editor.attempt(placeFiles(editor, files, { file: targetFile, spatialAt }));
          view.focus();
        },
        (error) => editor.report(error),
      );
    }
    const target = {
      at: snappedAt(view, event),
      file: targetFile,
      view,
    };
    return takeFiles(
      event,
      (candidate) => currentView === target.view && canDropPlanar(candidate),
      (files) => {
        if (currentView !== target.view) return;
        if (editor.document.kind !== "ok" || editor.document.file !== target.file) return;
        void placeFiles(editor, files, { at: target.at, file: target.file }).catch((error) => {
          editor.report?.(error);
        });
        target.view.focus();
      },
      (error) => editor.report?.(error),
    );
  };

  return { setView, update, dragOver, drop, clear };
}

/**
 * Horizontal inset and trailing clearance for viewport overlays (`ToolBar`, `SelectionName`).
 * Uses scaled `regions[side].size` to match `<Float>` in `client/layout/regions.tsx`.
 */
export const viewportOverlayLeft = (state: Pick<WorkspaceState, "floats" | "regions">): number =>
  (state.floats.left === undefined ? 0 : state.regions.left.size) + TOOLBAR_EDGE_GAP;

export const viewportOverlayRight = (state: Pick<WorkspaceState, "floats" | "regions">): number =>
  (state.floats.right === undefined ? 0 : state.regions.right.size) + TOOLBAR_EDGE_GAP;

function ToolBar({
  camera,
  wheel,
  spatial,
}: {
  readonly camera: EditCamera;
  readonly wheel: WheelStore;
  readonly spatial: SpatialView | undefined;
}) {
  const editor = useEditor();
  useExtensions((state) => state.tools);
  useUi((state) => state.selection);
  useDocument();
  const tools = editor.usableTools();
  const settings = useStore(editor.viewport, (state) => state);
  const wheelBehavior = useStore(wheel, (state) => state.behavior);
  const active = editor.activeTool;
  const zoom = useStore(camera, (state) => state.zoom);
  const left = useStore(editor.workspace, viewportOverlayLeft);
  const right = useStore(editor.workspace, viewportOverlayRight);
  const setWheelBehavior = (behavior: WheelBehavior) => {
    wheel.set({ behavior });
    writeWheelBehavior(behavior);
  };
  return (
    <Toolbar label={t.viewport.tools} style={[styles.bar, styles.from(left, right)]}>
      {spatial && (
        <Button look="quiet" onClick={() => spatial.setMode("3d")}>
          3D
        </Button>
      )}
      {tools.map(({ id, title, icon, shortcut }) => (
        <IconButton
          key={id}
          icon={icon}
          label={title}
          shortcut={shortcut && shortcutLabel(shortcut)}
          pressed={id === active?.id}
          onClick={() => editor.viewport.set({ tool: id })}
        />
      ))}
      <Separator />
      {switchesOf(editor).map(({ name, icon, shortcut }) => (
        <IconButton
          key={name}
          icon={icon}
          label={t.viewport[name]}
          shortcut={shortcutLabel(shortcut)}
          pressed={settings[name]}
          onClick={() => editor.viewport.set({ [name]: !settings[name] })}
        />
      ))}
      <Select
        label={t.viewport.gridSize}
        value={settings.gridSize}
        items={GRID_SIZES}
        style={[styles.grid, shared.number]}
        onChange={(gridSize) => editor.viewport.set({ gridSize })}
      />
      <Menu
        trigger={
          <Button
            look="quiet"
            aria-label={`${t.viewport.zoom} ${Math.round(zoom * 100)}%`}
            style={[styles.zoom, shared.number]}
          >
            {Math.round(zoom * 100)}%
            <Icon name="down" size={12} />
          </Button>
        }
      >
        <MenuItems
          items={[
            {
              id: "zoomIn",
              title: "Zoom in",
              hint: shortcutLabel("Mod+="),
              run: () => camera.zoomAt(ZOOM_STEP_FACTOR, camera.state),
            },
            {
              id: "zoomOut",
              title: "Zoom out",
              hint: shortcutLabel("Mod+-"),
              run: () => camera.zoomAt(1 / ZOOM_STEP_FACTOR, camera.state),
            },
            {
              id: "resetZoom",
              title: "Reset zoom (100%)",
              icon: "reset",
              hint: shortcutLabel("Mod+0"),
              run: () => camera.zoomAt(1 / camera.state.zoom, camera.state),
            },
            {
              id: "fit",
              title: t.viewport.frameAll,
              icon: "frame",
              hint: shortcutLabel("Shift+F"),
              run: () => editor.view.state.current?.frameAll(),
            },
          ]}
        />
        <MenuSeparator />
        <MenuChoice
          closes
          value={String(ZOOMS.find((to) => Math.round(zoom * 100) === Math.round(to * 100)) ?? "")}
          items={ZOOMS.map((to) => ({ value: String(to), title: `${to * 100}%` }))}
          onChange={(to) => camera.zoomAt(Number(to) / zoom, camera.state)}
        />
        <MenuSeparator />
        <MenuChoice
          title="Mouse wheel"
          value={wheelBehavior}
          items={[
            { value: "zoom", title: "Wheel to zoom" },
            { value: "pan", title: "Wheel to pan" },
          ]}
          onChange={setWheelBehavior}
        />
      </Menu>
      {active?.options && (
        <>
          <Separator />
          <active.options />
        </>
      )}
    </Toolbar>
  );
}

const restSample: ModelSample3D = { clip: "", clip2: "", seconds: 0, seconds2: 0, weight: 0 };

function ModelSamples({ model, spatial }: { model: ModelDescriptor3D; spatial: SpatialView }) {
  const [scene, setScene] = useState(model.defaultScene);
  const [sample, setSample] = useState(restSample);
  const { clips } = useMemo(() => modelChoices(model, scene), [model, scene]);
  const change = (next: Partial<ModelSample3D>, to = scene) => {
    const pose = { ...sample, ...next };
    setSample(pose);
    setScene(to);
    spatial.sample(to, pose);
  };
  const items = clips.map(({ name }) => ({ value: name, title: name }));
  return (
    <>
      {model.scenes.length > 1 && (
        <Select
          label="Model scene"
          value={scene}
          items={model.scenes.map((value) => ({ value, title: value }))}
          onChange={(value) => change(restSample, value)}
        />
      )}
      {clips.length > 0 &&
        (["clip", "clip2"] as const).map((key, index) => {
          if (index === 1 && !sample.clip) return null;
          const seconds = index === 0 ? "seconds" : "seconds2";
          const duration = clips.find((clip) => clip.name === sample[key])?.duration;
          return (
            <div key={key} {...stylex.props(styles.previewClip)}>
              <Select
                label={index === 0 ? "Clip" : "Second clip"}
                value={sample[key]}
                items={[
                  { value: "", title: index === 0 ? "Choose a clip" : "Blend with another clip" },
                  ...items,
                ]}
                onChange={(value) =>
                  change(
                    !value && key === "clip"
                      ? restSample
                      : { [key]: value, [seconds]: 0, ...(!value && { weight: 0 }) },
                  )
                }
              />
              {duration !== undefined && duration > 0 && (
                <div {...stylex.props(styles.previewRow)}>
                  <Slider
                    style={shared.grow}
                    label={index === 0 ? "Clip time" : "Second clip time"}
                    min={0}
                    max={duration}
                    step={0.001}
                    value={sample[seconds]}
                    onChange={(value) => change({ [seconds]: value })}
                  />
                  <span {...stylex.props(shared.number, styles.readout)}>
                    {sample[seconds].toFixed(2)}s
                  </span>
                </div>
              )}
            </div>
          );
        })}
      {sample.clip && sample.clip2 && (
        <div {...stylex.props(styles.previewRow)}>
          Blend
          <Slider
            style={shared.grow}
            label="Blend"
            min={0}
            max={1}
            step={0.01}
            value={sample.weight}
            onChange={(weight) => change({ weight })}
          />
          <span {...stylex.props(shared.number, styles.readout)}>
            {Math.round(sample.weight * 100)}%
          </span>
        </div>
      )}
    </>
  );
}

function coordinates({ x, y, z }: Vec3) {
  return [x, y, z].map((n) => n.toFixed(2)).join(", ");
}

function TerrainTarget({ brush }: { brush: TerrainBrush }) {
  const { mode, color, density } = useStore(brush.options, (s) => s);
  if (mode === "density" || mode === "erase") {
    const erase = mode === "erase";
    const change = (density: number) => brush.options.set({ density, mode: "density" });
    return (
      <>
        <FieldRow alone="one">
          <NumberField
            label={t.terrain.target}
            unit="%"
            unitPlacement="input"
            min={0}
            max={1}
            step={0.01}
            scale={100}
            value={erase ? 0 : density}
            onChange={change}
            onDrag={() => dragValue(erase ? 0 : density, change)}
          />
        </FieldRow>
        <IconButton
          icon="eraser"
          label={t.terrain.erase}
          pressed={erase}
          onClick={() => brush.options.set({ mode: erase ? "density" : "erase" })}
        />
      </>
    );
  }
  if (mode !== "paint") return null;
  const hex = "#" + color.toString(16).padStart(6, "0");
  const tint = (value: string) => brush.options.set({ color: Number.parseInt(value.slice(1), 16) });
  return (
    <div {...stylex.props(styles.brushColor)}>
      <ColorInput
        label={t.terrain.color}
        value={hex}
        onChange={tint}
        onDrag={() => dragValue(hex, tint)}
      />
    </div>
  );
}

function TerrainOptions({ brush }: { brush: TerrainBrush }) {
  const words = t.terrain;
  const { mode, shape, radius, strength } = useStore(brush.options, (s) => s);
  const elevation = mode === "raise" || mode === "lower";
  const resize = (radius: number) => brush.options.set({ radius });
  const pressure = (strength: number) => brush.options.set({ strength });
  return (
    <Toolbar label={words.tool} style={styles.brushOptions}>
      <div {...stylex.props(styles.brushModes)}>
        {(["raise", "lower", "level", "smooth", "paint", "density"] as const).map((value) => (
          <Button
            key={value}
            look="quiet"
            style={styles.brushMode}
            title={value === "level" ? words.levelHint : undefined}
            pressed={mode === value || (value === "density" && mode === "erase")}
            onClick={() => brush.options.set({ mode: value })}
          >
            {words[value]}
          </Button>
        ))}
      </div>
      <div {...stylex.props(styles.brushModes)}>
        {(["circle", "square"] as const).map((value) => (
          <IconButton
            key={value}
            icon={{
              path:
                value === "circle"
                  ? "M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11"
                  : "M3 3h10v10H3z",
            }}
            label={words[value]}
            pressed={shape === value}
            onClick={() => brush.options.set({ shape: value })}
          />
        ))}
      </div>
      <FieldRow alone="one">
        <NumberField
          label={words.radius}
          unit="m"
          unitPlacement="input"
          min={0.001}
          max={Infinity}
          step={0.1}
          value={radius}
          onChange={resize}
          onDrag={() => dragValue(radius, resize)}
        />
      </FieldRow>
      <FieldRow alone="one">
        <NumberField
          label={words.strength}
          unit={elevation ? "m" : "%"}
          unitPlacement="input"
          min={0}
          max={1}
          step={0.01}
          scale={elevation ? 1 : 100}
          value={strength}
          onChange={pressure}
          onDrag={() => dragValue(strength, pressure)}
        />
      </FieldRow>
    </Toolbar>
  );
}

const debugTitles: Record<RenderDebugMode, string> = {
  none: "Shaded",
  albedo: "Albedo",
  normal: "Normals",
  roughness: "Roughness",
  metalness: "Metalness",
  linearDepth: "Linear depth",
  shadowCascades: "Shadow cascades",
  lightClusters: "Light clusters",
  overdraw: "Overdraw",
  mipDensity: "Mip density",
  aoBentNormal: "Bent normals",
  ssil: "Indirect light",
  ssr: "Reflections",
  wireframe: "Wireframe",
};
const debugChoices = renderDebugModes.map((value) => ({ value, title: debugTitles[value] }));

function SpatialTools({
  view,
  spatial,
  left,
  right,
}: {
  view: EditView;
  spatial: SpatialView;
  left: number;
  right: number;
}) {
  const editor = useEditor();
  const { mode, debugView, camera, projection, space, anchor, editShape, shot, terrainAvailable } =
    useStore(spatial.settings, (s) => s);
  const open = useDocument();
  const id = useUi((state) => state.selection[0]);
  const selected = open.kind === "ok" && id ? open.resolved.entities.get(id) : undefined;
  let owner = selected?.components.Collider3D ? selected : undefined;
  while (owner && !owner.components.RigidBody3D)
    owner =
      owner.parent && open.kind === "ok" ? open.resolved.entities.get(owner.parent) : undefined;
  const collider = selected?.components.Collider3D;
  const joint = selected?.components.Joint3D;
  const endpoint = selected?.components[anchor === "a" ? "JointBodyA3D" : "JointBodyB3D"]?.target;
  const { descriptor, error } = useStore(spatial.model, (s) => s);
  const { grid, snap, tool } = useStore(editor.viewport, (s) => s);
  const file = useUi((s) => s.file);
  const problem = useStore(view.problem, (s) => s.frame ?? s.document);
  const [navigation, setNavigation] = useState(false);
  const maps = editor.project.navigation3D?.filter((recipe) => recipe.scene === file);
  const brush = terrainAvailable && mode === "3d" && !problem ? spatial.terrain : undefined;
  const painting = brush && tool === "terrain";
  const tools = (
    <>
      <Toolbar label={t.viewport.tools} style={styles.spatialBar}>
        {mode !== "model" && (
          <Button look="quiet" onClick={() => spatial.setMode("2d")}>
            2D
          </Button>
        )}
        {mode === "3d" && (
          <>
            {editor
              .usableTools()
              .filter((t) => ["select", "move", "rotate", "scale"].includes(t.id))
              .map(({ id, icon, title, shortcut }) => (
                <IconButton
                  key={id}
                  icon={icon}
                  label={title}
                  shortcut={shortcut}
                  pressed={tool === id}
                  onClick={() => editor.viewport.set({ tool: id })}
                />
              ))}
            {brush && (
              <Button
                icon="brush"
                look="quiet"
                title={t.terrain.gestures}
                pressed={tool === "terrain"}
                onClick={() => {
                  spatial.cancel();
                  editor.viewport.set({ tool: tool === "terrain" ? "select" : "terrain" });
                }}
              >
                {t.terrain.tool}
              </Button>
            )}
            {collider && owner && (
              <Button
                look="quiet"
                title="Select rigid body"
                onClick={() => editor.select([owner.id])}
              >
                Body · {owner.id}
              </Button>
            )}
            {joint && typeof endpoint === "string" && (
              <Button
                look="quiet"
                title="Switch joint anchor"
                onClick={() => spatial.setPhysicsTool({ anchor: anchor === "a" ? "b" : "a" })}
              >
                Anchor {anchor.toUpperCase()} · {endpoint}
              </Button>
            )}
            {collider &&
              selected?.components.Transform3D &&
              (tool === "move" || tool === "rotate") && (
                <Button
                  look="quiet"
                  title="Switch edit target"
                  onClick={() => spatial.setPhysicsTool({ editShape: !editShape })}
                >
                  {editShape ? "Collider" : "Transform"}
                </Button>
              )}
            {!painting && (
              <Button
                look="quiet"
                disabled={!!collider && tool === "scale"}
                onClick={() => spatial.switchSpace()}
              >
                {collider && tool === "scale" ? "Local" : space === "world" ? "World" : "Local"}
              </Button>
            )}
            <Separator />
            <IconButton
              icon="grid"
              label={t.viewport.grid}
              pressed={grid}
              onClick={() => editor.viewport.set({ grid: !grid })}
            />
            {!painting && (
              <IconButton
                icon="snap"
                label={t.viewport.snap}
                pressed={snap}
                onClick={() => editor.viewport.set({ snap: !snap })}
              />
            )}
            {!painting && !!maps?.length && (
              <Button look="quiet" pressed={navigation} onClick={() => setNavigation(!navigation)}>
                Navigation
              </Button>
            )}
          </>
        )}
        {mode !== "camera" && (
          <>
            <IconButton
              icon="frame"
              label={t.viewport.frame}
              shortcut="F"
              onClick={() => view.frameSelection()}
            />
            <Button look="quiet" onClick={() => spatial.switchProjection()}>
              {t.viewport[projection]}
            </Button>
          </>
        )}
        {camera && (
          <IconButton
            icon="camera"
            label={"Preview " + camera}
            pressed={mode === "camera"}
            onClick={() => spatial.setMode(mode === "camera" ? "3d" : "camera")}
          />
        )}
        {!painting && (
          <Select
            label="Render view"
            value={debugView}
            items={debugChoices}
            onChange={(debugView) => {
              spatial.settings.set({ debugView });
              spatial.redraw();
            }}
          />
        )}
        {painting && <TerrainTarget brush={brush} />}
      </Toolbar>
      {painting && <TerrainOptions brush={brush} />}
    </>
  );
  return (
    <>
      <div {...stylex.props(styles.bar, styles.spatialPanel, styles.from(left, right))}>
        {tools}
      </div>
      {navigation && !painting && mode === "3d" && !problem && !!maps?.length && (
        <NavigationPreview key={file} spatial={spatial} left={left} right={right} maps={maps} />
      )}
      {mode === "camera" && shot && !problem && (
        <dl
          aria-label="Camera shot"
          {...stylex.props(styles.bar, styles.shot, styles.from(left, right))}
        >
          <dt>Pivot</dt>
          <dd {...stylex.props(styles.shotValue)}>{coordinates(shot.pivot)}</dd>
          <dt>Desired eye</dt>
          <dd {...stylex.props(styles.shotValue)}>{coordinates(shot.desired)}</dd>
          <dt>Eye</dt>
          <dd {...stylex.props(styles.shotValue)}>{coordinates(shot.eye)}</dd>
          <dt>Distance</dt>
          <dd {...stylex.props(styles.shotValue)}>{shot.distance.toFixed(2)} m</dd>
          <dt>Near plane</dt>
          <dd {...stylex.props(styles.shotValue)}>
            {shot.nearWidth.toFixed(2)} × {shot.nearHeight.toFixed(2)} m
          </dd>
          <dt>Protection</dt>
          <dd {...stylex.props(styles.shotValue)}>{shot.status}</dd>
          {shot.status !== "disabled" && (
            <>
              <dt>Margin</dt>
              <dd {...stylex.props(styles.shotValue)}>{shot.margin.toFixed(3)} m</dd>
            </>
          )}
          {shot.step !== undefined && (
            <>
              <dt>Physics step</dt>
              <dd {...stylex.props(styles.shotValue)}>{shot.step}</dd>
            </>
          )}
          {shot.collider !== undefined && (
            <>
              <dt>Collider</dt>
              <dd {...stylex.props(styles.shotValue)}>{shot.collider}</dd>
            </>
          )}
        </dl>
      )}
      {problem || error ? (
        <div
          role="alert"
          {...stylex.props(
            styles.bar,
            styles.preview,
            styles.from(left, right),
            styles.problemScroll,
          )}
        >
          {error ?? problem}
        </div>
      ) : (
        mode === "model" &&
        descriptor &&
        (descriptor.clips.length > 0 || descriptor.scenes.length > 1) && (
          <div {...stylex.props(styles.bar, styles.preview, styles.from(left, right))}>
            <ModelSamples key={file} spatial={spatial} model={descriptor} />
          </div>
        )
      )}
    </>
  );
}

const planarSettings = new Store({ mode: "2d" as const });

interface ViewportProps {
  readonly camera: EditCamera;
  readonly wheel: WheelStore;
  readonly play: PlayService;
  readonly log: ConsoleLog;
}

function ViewportPanel({ camera, wheel, play, log }: ViewportProps) {
  const editor = useEditor();
  const assets = useSession((state) => state.assets);
  const collisionFingerprint = useSession(() => editor.registry.geometry3D?.fingerprint);
  const sessionReady = useSession((state) => state.source !== null);
  const connection = useSession((state) => state.connection);
  const content = useStore(editor.contentState, (state) => state);
  const ready =
    sessionReady &&
    (content.status === "ready" || (content.status === "error" && content.lastValid !== undefined));
  const hasScene = useDocument().kind === "ok";
  const run = useStore(play.state, (state) => state.run);
  const viewportFit = useStore(play.viewportFit, (state) => state.mode);
  const view = useStore(editor.view, (state) => state.current);
  const mode = useStore(
    view?.spatial?.settings ?? planarSettings,
    (s: Pick<SpatialView["settings"]["state"], "mode">) => s.mode,
  );
  const [failure, setFailure] = useState<string | null>(null);
  const [failureDismissed, setFailureDismissed] = useState(false);
  const [bootAttempt, setBootAttempt] = useState(0);
  const spatialPlace = useRef<SpatialPlace>(undefined);
  const edit = useRef<HTMLDivElement>(null);
  const gameHost = useRef<HTMLDivElement>(null);
  const game = useRef<HTMLDivElement>(null);
  const [fitSize, setFitSize] = useState<{
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const [menuTarget, setMenuTarget] = useState<ViewportMenuTarget | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const [dropPreview] = useState(() =>
    createDropPreviewController(editor, { onActiveChange: setDropActive }),
  );
  const left = useStore(editor.workspace, viewportOverlayLeft);
  const right = useStore(editor.workspace, viewportOverlayRight);
  const showSelectionName = useStore(
    editor.workspace,
    ({ regions, floats, away }) =>
      !["entities", "components"].some(
        (id) =>
          away.has(id) ||
          Object.values(floats).includes(id) ||
          Object.values(regions).some(({ groups }) => groups.some(({ shown }) => shown === id)),
      ),
  );

  useEffect(() => {
    dropPreview.setView(run === null ? view : null);
  }, [dropPreview, run, view]);

  useEffect(() => {
    if (!view || run !== null) dropPreview.clear();
    const cancel = () => dropPreview.clear();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    window.addEventListener("dragend", cancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("dragend", cancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", onKeyDown);
      cancel();
    };
  }, [dropPreview, run, view]);

  // Assets are cached by name and the physics backend binds its catalog at startup.
  useEffect(() => {
    const container = edit.current;
    if (!container || !ready) return;
    let disposed = false;
    let opened: EditView | null = null;
    setFailure(null);
    setFailureDismissed(false);
    log.restarts("edit");
    EditView.open({
      editor,
      spatialPlace: spatialPlace.current,
      container,
      camera,
      log,
      wheelBehavior: () => wheel.state.behavior,
    })
      .then(async (next) => {
        if (disposed) return next.dispose();
        opened = next;
        await next.firstFrame;
        if (disposed) return;
        editor.view.set({ current: next });
      })
      .catch((error: unknown) => {
        if (disposed) return;
        opened?.dispose();
        opened = null;
        viewportLog.error("{error}", { error });
        setFailure(error instanceof Error ? error.message : String(error));
      });
    return () => {
      disposed = true;
      if (opened && editor.view.state.current === opened)
        spatialPlace.current = opened.rememberSpatialPlace();
      editor.view.set({ current: null });
      opened?.dispose();
    };
  }, [editor, camera, wheel, log, assets, collisionFingerprint, ready, bootAttempt]);
  // A panel that comes or goes beside it moves the middle of the view. The picture stays where it is.
  useLayoutEffect(() => {
    const container = edit.current;
    if (!container) return;
    const middle = () => {
      const { left, top, width, height } = container.getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2 };
    };
    camera.centre(middle());
    const observer = new ResizeObserver(() =>
      camera.centre(middle(), editor.view.state.current?.frameAgain()),
    );
    observer.observe(container);
    return () => observer.disconnect();
  }, [editor, camera]);
  useEffect(() => {
    play.container = game.current;
    return () => void (play.container = null);
  }, [play]);
  useLayoutEffect(() => {
    const host = gameHost.current;
    if (!host || viewportFit !== "fit-16-9") {
      setFitSize(null);
      return;
    }
    const update = () => {
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const width = Math.max(1, Math.floor(Math.min(rect.width, (rect.height * 16) / 9)));
      const height = Math.max(1, Math.floor((width * 9) / 16));
      setFitSize((prev) =>
        prev && prev.width === width && prev.height === height ? prev : { width, height },
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(host);
    return () => observer.disconnect();
  }, [viewportFit]);
  // The keyboard goes to whichever of the two is visible now.
  const releaseInput = () => {
    const footer = gameHost.current?.nextElementSibling;
    footer
      ?.querySelector<HTMLElement>('input[type="range"]:enabled, button:enabled')
      ?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (run) releaseInput();
    else edit.current?.focus();
  }, [run]);

  const logicalView = {
    width: editor.project.viewSize?.width > 0 ? editor.project.viewSize.width : 1280,
    height: editor.project.viewSize?.height > 0 ? editor.project.viewSize.height : 720,
  };
  const fitScale =
    viewportFit === "fit-16-9" && fitSize
      ? Math.min(fitSize.width / logicalView.width, fitSize.height / logicalView.height)
      : 1;

  const waitingForScene =
    !view &&
    failure === null &&
    content.status !== "error" &&
    (connection === "connecting" || (connection === "open" && hasScene));
  return (
    <div {...stylex.props(styles.fill, styles.workspace)}>
      <ViewportContextMenu
        target={menuTarget}
        trigger={
          <div
            {...stylex.props(styles.fill)}
            aria-hidden={run !== null}
            inert={run !== null}
            style={run ? { visibility: "hidden" } : undefined}
            onDragOver={(event: DragEvent) =>
              dropPreview.dragOver(event, edit.current?.getBoundingClientRect())
            }
            onDragLeave={(event: DragEvent) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                dropPreview.clear();
              }
            }}
            onDrop={(event: DragEvent) => {
              dropPreview.drop(event);
            }}
          >
            <div
              ref={edit}
              data-viewport-loading={waitingForScene ? "" : undefined}
              {...stylex.props(styles.fill, styles.edit, shared.focus)}
              tabIndex={0}
              role="application"
              aria-label={t.viewport.title}
              onContextMenu={(event) => {
                if (!view || editor.document.kind !== "ok" || !view.canOpenContextMenu(event)) {
                  event.preventDefault();
                  event.stopPropagation();
                  return;
                }
                const { under, world } = view.menuTargetAt(event);
                const screen = { x: event.clientX, y: event.clientY };
                setMenuTarget(
                  under.length > 0
                    ? { kind: "entity", under, screen }
                    : { kind: "canvas", world, screen },
                );
              }}
            />
          </div>
        }
      />
      <div
        ref={gameHost}
        {...stylex.props(styles.gameHost, run && styles.visible)}
        aria-hidden={!run}
      >
        <div
          {...stylex.props(styles.game, viewportFit === "fill" && styles.gameFill)}
          style={
            viewportFit === "fit-16-9" && fitSize
              ? { width: `${fitSize.width}px`, height: `${fitSize.height}px` }
              : undefined
          }
        >
          <div
            ref={game}
            {...stylex.props(!(viewportFit === "fit-16-9" && fitSize) && styles.fill)}
            style={
              viewportFit === "fit-16-9" && fitSize
                ? {
                    position: "absolute",
                    left: "50%",
                    top: "50%",
                    width: `${logicalView.width}px`,
                    height: `${logicalView.height}px`,
                    transform: `translate(-50%, -50%) scale(${fitScale})`,
                    transformOrigin: "center",
                  }
                : undefined
            }
            data-game
            onPointerDownCapture={() => game.current?.focus({ preventScroll: true })}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || isComposing(event) || event.defaultPrevented) return;
              event.preventDefault();
              event.stopPropagation();
              releaseInput();
            }}
            data-viewport-fit={viewportFit}
            tabIndex={-1}
          />
          {run && <Paused run={run} game={game} />}
          {run && <UiPickOverlay run={run} game={game} />}
        </div>
        {run?.navigationInspector && (
          <PlayNavigation run={run} inspector={run.navigationInspector} left={left} right={right} />
        )}
      </div>
      {run && <PlayDebugControls play={play} run={run} />}
      {run && <PlayPinnedBanner run={run} />}
      {dropActive && <div {...stylex.props(styles.fill, styles.drop)} />}
      {!run &&
        (mode !== "2d" && view?.spatial ? (
          <SpatialTools view={view} spatial={view.spatial} left={left} right={right} />
        ) : (
          <ToolBar camera={camera} wheel={wheel} spatial={view?.spatial} />
        ))}
      {!run &&
        (typeof ENGINE_GRAPHICS3D === "undefined" || ENGINE_GRAPHICS3D) &&
        (!view || mode === "3d" || mode === "camera") && (
          <LightReview view={view} left={left} right={right} aboveSelection={showSelectionName} />
        )}
      {!run && view && (mode === "2d" || mode === "3d") && (
        <CollisionReview view={view} mode={mode} right={right} />
      )}
      {showSelectionName && <SelectionName />}
      {!run && failure !== null && !failureDismissed && (
        <div data-viewport-fatal-error="" {...stylex.props(styles.fatalWrap)}>
          <div role="alert" {...stylex.props(styles.fatalCard)}>
            <div {...stylex.props(styles.fatalHeader)}>
              <Icon name="problem" size={16} style={styles.fatalIcon} />
              <span>Viewport failed to start</span>
            </div>
            <ScrollFade style={styles.problemScroll}>
              <pre>{failure}</pre>
            </ScrollFade>
            <div {...stylex.props(styles.fatalActions)}>
              <Button look="quiet" onClick={() => setBootAttempt((n) => n + 1)}>
                Retry
              </Button>
              <Button
                look="quiet"
                onClick={() => {
                  editor.showPanel("console");
                  focusPanel(editor.workspace, "console");
                }}
              >
                {t.notices.console}
              </Button>
              <Button look="quiet" onClick={() => setFailureDismissed(true)}>
                Dismiss
              </Button>
            </div>
          </div>
        </div>
      )}
      {!run && failure !== null && failureDismissed && (
        <div data-viewport-fatal-chip="" {...stylex.props(styles.fatalChip)}>
          <Button look="quiet" onClick={() => setFailureDismissed(false)}>
            <Icon name="problem" size={14} style={styles.fatalIcon} />
            <span>Viewport error</span>
          </Button>
          <Button
            look="quiet"
            onClick={() => {
              editor.showPanel("console");
              focusPanel(editor.workspace, "console");
            }}
          >
            {t.notices.console}
          </Button>
        </div>
      )}
      {failure === null && !view && <p {...stylex.props(styles.note)}>{t.viewport.starting}</p>}
      {mode === "2d" && view && !run && (
        <>
          <MarkerMenu view={view} />
          <Values view={view} />
          <DragHudPill view={view} />
          <ViewportStatusHud view={view} camera={camera} log={log} left={left} right={right} />
        </>
      )}
    </div>
  );
}

/** Shows a non-obstructive banner when inspecting another document tab while Play stays pinned. */
function PlayPinnedBanner({ run }: { readonly run: PlayRun }) {
  const editor = useEditor();
  const openFile = useUi((state) => state.file);
  const activeScene = useStore(run.state, (state) => state.activeScene ?? run.from ?? "");
  if (!activeScene || openFile === activeScene) return null;
  const labelScene = activeScene.split("/").pop() ?? activeScene;
  const returnTarget = editor.canOpen(activeScene) ? activeScene : run.from;
  return (
    <div data-play-pinned-banner="" {...stylex.props(styles.pinnedBanner)}>
      <span title={activeScene} {...stylex.props(shared.ellipsis)}>
        {labelScene}
      </span>
      {returnTarget && (
        <IconButton
          icon="file"
          label={t.play.returnToPlay}
          onClick={() => editor.open(returnTarget, { recordHistory: false })}
        />
      )}
    </div>
  );
}

/** The only place that says what is selected while the panels that do are not there. */
function SelectionName() {
  const editor = useEditor();
  const open = useDocument();
  const selection = useUi((state) => state.selection);
  const left = useStore(editor.workspace, viewportOverlayLeft);
  const right = useStore(editor.workspace, viewportOverlayRight);
  const [id] = selection;
  if (id === undefined || open.kind !== "ok") return null;
  const { resolved } = open;
  const isOne = selection.length === 1;
  const isInstance = isOne && instanceRoots(resolved).has(id);
  const hasChildren =
    isOne && [...resolved.entities.values()].some((entity) => entity.parent === id);
  const rawIcon = isOne
    ? editor.iconOf(resolved.entities.get(id)?.components ?? {}, hasChildren)
    : null;
  const icon = isInstance && (rawIcon === "group" || rawIcon === "place") ? "prefab" : rawIcon;
  return (
    <div {...stylex.props(styles.bar, styles.selection, styles.from(left, right))}>
      <Button
        look="quiet"
        title={t.components.title}
        onClick={() => editor.showPanel("components")}
      >
        {icon && <Icon name={icon} style={isInstance ? styles.prefab : shared.muted} />}
        {isOne ? entityName(resolved, id) : t.components.selected(selection.length)}
      </Button>
    </div>
  );
}

/** Maps pointer client coordinates relative to the fitted Play canvas logical dimensions rather than scaled/outer boxes. */
export function playCanvasCoordinates(
  clientX: number,
  clientY: number,
  gameContainer: HTMLElement | null,
  fallbackTarget: HTMLElement,
): { readonly x: number; readonly y: number } {
  const target = gameContainer?.querySelector("canvas") ?? gameContainer ?? fallbackTarget;
  const rect = target.getBoundingClientRect();
  const scaleX = rect.width > 0 && target.clientWidth > 0 ? target.clientWidth / rect.width : 1;
  const scaleY = rect.height > 0 && target.clientHeight > 0 ? target.clientHeight / rect.height : 1;
  return { x: (clientX - rect.left) * scaleX, y: (clientY - rect.top) * scaleY };
}

/** Captures pointer hover and click over the Play viewport while UI Pick Mode is active. */
export function UiPickOverlay({
  run,
  game,
}: {
  readonly run: PlayRun;
  readonly game?: RefObject<HTMLElement | null>;
}) {
  const editor = useEditor();
  const active = useStore(run.uiPick, (state) => state.active);
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      const ui = run.app.tryGet(UiApi);
      const next = { ...run.uiPick.state, active: false, hoveredId: null };
      run.uiPick.set(next);
      if (ui) syncUiDebugTargets(ui, run.uiDebug, next);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, run]);

  if (!active) return null;
  return (
    <div
      data-ui-pick-overlay=""
      {...stylex.props(styles.fill, styles.uiPickOverlay)}
      onMouseMove={(event) => {
        const ui = run.app.tryGet(UiApi);
        if (!ui) return;
        const { x, y } = playCanvasCoordinates(
          event.clientX,
          event.clientY,
          game?.current ?? null,
          event.currentTarget,
        );
        const hit = pickUiNodeAt(ui, x, y);
        const next = { ...run.uiPick.state, hoveredId: hit?.id ?? null };
        run.uiPick.set(next);
        syncUiDebugTargets(ui, run.uiDebug, next);
      }}
      onMouseLeave={() => {
        const ui = run.app.tryGet(UiApi);
        const next = { ...run.uiPick.state, hoveredId: null };
        run.uiPick.set(next);
        if (ui) syncUiDebugTargets(ui, run.uiDebug, next);
      }}
      onMouseDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const ui = run.app.tryGet(UiApi);
        if (!ui) return;
        const { x, y } = playCanvasCoordinates(
          event.clientX,
          event.clientY,
          game?.current ?? null,
          event.currentTarget,
        );
        const hit = pickUiNodeAt(ui, x, y);
        const next = {
          ...run.uiPick.state,
          active: false,
          hoveredId: null,
          selectedId: hit?.id ?? null,
          pickSeq: (run.uiPick.state.pickSeq ?? 0) + 1,
        };
        run.uiPick.set(next);
        syncUiDebugTargets(ui, run.uiDebug, next);
        if (hit) editor.showPanel("uiInspector");
      }}
    />
  );
}

/** Over a game that is paused: what is clicked is selected, and the game does not hear of it. */
function Paused({
  run,
  game,
}: {
  readonly run: PlayRun;
  readonly game: RefObject<HTMLElement | null>;
}) {
  const paused = useStore(run.state, (state) => state.mode === "paused");
  if (!paused) return null;
  return (
    <div
      data-play-paused-overlay=""
      {...stylex.props(styles.fill)}
      // Unlike the one for pointers, this event counts the clicks.
      onMouseDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        const { x, y } = playCanvasCoordinates(
          event.clientX,
          event.clientY,
          game.current,
          event.currentTarget,
        );
        const add = event.shiftKey || event.metaKey || event.ctrlKey;
        run.select(x, y, { add, clicks: event.detail });
      }}
    />
  );
}

/** Which of the entities under one marker is meant. */
function MarkerMenu({ view }: { readonly view: EditView }) {
  const editor = useEditor();
  const { at, ids } = useStore(view.choice, (state) => state);
  const open = useDocument();
  return (
    <MenuAt at={at && view.toPage(at)} onClose={() => view.choice.set({ at: null })}>
      <MenuItems
        items={ids.map((id) => ({
          id,
          title: open.kind === "ok" ? entityName(open.resolved, id) : id,
          icon: editor.iconOf(
            (open.kind === "ok" && open.resolved.entities.get(id)?.components) || {},
          ),
          run: () => editor.select([id]),
        }))}
      />
    </MenuAt>
  );
}

/** The edit view with its tools. */
export const createViewportPlugin = (log: ConsoleLog) =>
  definePlugin({
    name: "editor-viewport",
    requires: [EditorServiceKey, PlayServiceKey],
    layer: () =>
      Layer.effectDiscard(
        Effect.gen(function* () {
          const editor = yield* EditorServiceKey;
          const play = yield* PlayServiceKey;
          const owner = "editor-viewport";
          if (
            (typeof ENGINE_GRAPHICS3D === "undefined" || ENGINE_GRAPHICS3D) &&
            editor.hasCommand("terrain.stroke")
          ) {
            const { terrainFiles } = yield* Effect.promise(() => import("./terrainFiles"));
            if (editor.project.dataKinds.some((kind) => kind.suffix === terrainFiles.suffix))
              yield* editor.dataFiles(terrainFiles, owner);
          }
          const camera = new EditCamera(sessionStorage);
          const zoom = (factor?: number) => {
            const view = editor.view.state.current;
            if (view?.spatial && !view.planar) {
              if (factor === undefined) view.frameAll();
              else view.spatial.zoom(factor);
            } else camera.zoomAt(factor ?? 1 / camera.state.zoom, camera.state);
          };
          const wheel: WheelStore = new Store({ behavior: readWheelBehavior() });
          yield* Effect.acquireRelease(
            Effect.sync(() => camera.persist()),
            (stop) => Effect.sync(stop),
          );
          yield* editor.panel(
            {
              id: "viewport",
              title: t.viewport.title,
              icon: "scene",
              area: "center",
              render: () => <ViewportPanel camera={camera} wheel={wheel} play={play} log={log} />,
            },
            owner,
          );
          // Selecting is what every tool leaves the pointer to, so this one only adds the corners to scale with.
          yield* editor.viewportTool(
            {
              id: "select",
              title: t.viewport.select,
              icon: "select",
              shortcut: "Q",
              create: frameHandles,
            },
            owner,
          );
          yield* editor.action(
            {
              id: "viewport.frame",
              icon: "frame",
              title: () =>
                editor.ui.state.selection.length > 0 ? t.viewport.frame : t.viewport.frameAll,
              shortcut: "F",
              blocked: () => (editor.view.state.current ? null : t.blocked.starting),
              run: () => editor.view.state.current?.frameSelection(),
            },
            owner,
          );
          yield* editor.action(
            {
              id: "viewport.frameAll",
              icon: "frame",
              title: t.viewport.frameAll,
              shortcut: "Shift+F",
              blocked: () => (editor.view.state.current ? null : t.blocked.starting),
              run: () => editor.view.state.current?.frameAll(),
            },
            owner,
          );
          yield* editor.action(
            {
              id: "viewport.resetZoom",
              icon: "reset",
              title: "Reset zoom (100%)",
              shortcut: "Mod+0",
              blocked: () => (editor.view.state.current ? null : t.blocked.starting),
              run: () => zoom(),
            },
            owner,
          );
          yield* editor.action(
            {
              id: "viewport.zoomIn",
              title: "Zoom in",
              shortcut: "Mod+=",
              blocked: () => (editor.view.state.current ? null : t.blocked.starting),
              run: () => zoom(ZOOM_STEP_FACTOR),
            },
            owner,
          );
          yield* editor.action(
            {
              id: "viewport.zoomOut",
              title: "Zoom out",
              shortcut: "Mod+-",
              blocked: () => (editor.view.state.current ? null : t.blocked.starting),
              run: () => zoom(1 / ZOOM_STEP_FACTOR),
            },
            owner,
          );
          for (const { name, icon, shortcut } of switchesOf(editor)) {
            yield* editor.action(
              {
                id: `viewport.${name}`,
                title: t.viewport[name],
                icon,
                shortcut,
                run: () => editor.viewport.set({ [name]: !editor.viewport.state[name] }),
              },
              owner,
            );
          }
        }),
      ),
  });
