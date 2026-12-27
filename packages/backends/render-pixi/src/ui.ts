import type { App, Plugin } from "@takten/core";
import { v2 } from "@takten/math";
import { Render, SmoothMesh, type QualityTier } from "@takten/render";
import type { TypewriterRevealEffect } from "@takten/text";
import {
  drawnHeight,
  drawnRotation,
  drawnScaleX,
  drawnScaleY,
  drawnWidth,
  icons,
  screenScale,
  textLayoutOf,
  toRgbNumber,
  UiApi,
  writeNodeRadii,
  type IconName,
  type IconResolver,
  type IconShape,
  type PaintKey,
  type UiNode,
} from "@takten/ui";
import { Container, Matrix, type Renderer } from "pixi.js";

import { PixiRender, type PixiSync, type PixiSyncContext } from "./backend";
import { setCut, setFlash } from "./batchNodes";
import type { Cut } from "./cut";
import { activeDiagnostic } from "./diagnostics";
import { CanvasGroup } from "./groupFade";
import { rimScale, type MeshNode } from "./meshNode";
import { PixiText, type PixiTextApi } from "./text";
import { UiBackdropBlurNode } from "./uiBackdropBlur";
import {
  bucketScope,
  clipping,
  markEnclosingScopeDirty,
  resolveClipOwnership,
  type UiMask,
  UiScope,
  updateCut,
  updateMask,
  updateRevealClip,
  writeTextBounds,
} from "./uiBuckets";
import "./uiClipMesh";
import { UiLabels } from "./uiLabels";
import {
  hasBoxBorder,
  MESH_PARTS,
  paintBox,
  paintDrawing,
  paintIcon,
  paintImage,
  paintMaterial,
  paintOutline,
  paintShadows,
  paintVector,
  refreshBoxMaterial,
  refreshImageMaterial,
  syncInlineSdfs,
  toAbgr,
  writeNodeBorders,
  type MaterialCustomState,
  type MeshPart,
  type ShownImage,
  type UiMaterialEnv,
} from "./uiMaterial";
import type { UiClipState, UiSdfNode } from "./uiSdfPipe";
import type { UiTextView } from "./uiTextPipe";

export { imageMesh } from "./uiMaterial";

export interface PixiUiOptions {
  /** The screen layer the interface is drawn on, above everything else there. Default "ui". */
  readonly layer?: string;
  /** Z-index of the UI root container on that layer. Default `2 ** 40`. */
  readonly zIndex?: number;
}

/** What moves or resizes a box while it is animated. */
const MOVING = new Set<PaintKey>(["x", "y", "dx", "dy", "dw", "dh", "shakeX", "shakeY"]);

/** Pixi objects of one box. */
interface View {
  readonly container: Container;
  readonly dropShadows: UiSdfNode[];
  readonly insetShadows: UiSdfNode[];
  backdropBlur: UiBackdropBlurNode | undefined;
  box: UiSdfNode | undefined;
  outline: UiSdfNode | undefined;
  icon: UiSdfNode | undefined;
  vectorSdf: UiSdfNode | undefined;
  readonly parts: Partial<Record<MeshPart, MeshNode>>;
  readonly vectorMeshes: MeshNode[];
  materialParams: Float32Array | undefined;
  materialSize: [number, number] | undefined;
  materialSourceRect: [number, number, number, number] | undefined;
  materialCustom: MaterialCustomState | undefined;
  imageBoxLocalUv: boolean;
  text: UiTextView | undefined;
  readonly inlineBgSdfs: UiSdfNode[];
  readonly inlineFgSdfs: UiSdfNode[];
  textMinX: number;
  textMinY: number;
  textMaxX: number;
  textMaxY: number;
  labels: UiLabels | undefined;
  /** In use while it is partly transparent and has several parts. */
  fade: CanvasGroup | undefined;
  scope: UiScope | undefined;
  clip: UiMask | undefined;
  wasVisible: boolean;
  hasSkew: boolean;
  cascadesOpacity: boolean;
  /** Active analytic clip state produced by this box when `overflow: "hidden"` and upright. */
  clipState: UiClipState | undefined;
  /** Active analytic clip state produced by this box when `paint.reveal < 1` and upright. */
  revealClipState: UiClipState | undefined;
  /** Effective analytic clip applied to this box's own SDF & text primitives. */
  withinClip: UiClipState | undefined;
  /** The windows it is seen through: as its parents say, its own `reveal` on top, and what it makes of its content. */
  within: Cut | undefined;
  reveal: Cut | undefined;
  window: Cut | undefined;
  children: readonly UiNode[];
}

function moving(node: UiNode): boolean {
  return node.drifting || node.tracks.some((track) => MOVING.has(track.key));
}

const originScratch = { x: 0, y: 0 };

function writeOriginInParent(node: UiNode, out: { x: number; y: number }): void {
  const { box, paint, parent } = node;
  out.x = box.x + paint.x + paint.dx + paint.shakeX - (parent?.scrollX ?? 0);
  out.y = box.y + paint.y + paint.dy + paint.shakeY - (parent?.scrollY ?? 0);
}

/** True when `node` is a standalone shadowed label eligible for single-pass combined opacity (0 extra RTs). */
function canCombineShadowedText(node: UiNode, view: View | undefined, tier: QualityTier): boolean {
  const { paint, text, image, icon, shadows, labels, drawing, vector, material, inherited } = node;
  if (!text || !inherited?.shadow || inherited.shadow.color[3] <= 0) return false;
  if (node.opacityMode === "cascade") return false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.opacityMode === "cascade" && parent.paint.opacity < 1) return false;
  }
  if (image || material || icon || drawing || vector || labels) return false;
  if (paint.background[3] > 0 || node.gradient !== undefined || hasBoxBorder(node)) return false;
  if (tier !== "low" && node.backdropBlur > 0) return false;
  if (paint.outlineWidth > 0 && paint.outlineColor[3] > 0) return false;
  if (shadows) {
    for (let i = 0; i < shadows.length; i++) {
      if (shadows[i]!.color[3] > 0) return false;
    }
  }
  if (text.options.markup) return false;
  if (view?.text && (view.text.hasGlyphOverlap || view.text.hasDecorations)) return false;
  // Check if any visible child contributes parts.
  for (let i = 0; i < node.painted.length; i++) {
    const child = node.painted[i]!;
    if (child.layout.display === "none" || child.concealed || child.paint.opacity <= 0) continue;
    if (!node.ui.shared.flying.has(child)) return false;
  }
  return true;
}

/**
 * Pieces drawn for a box and what is in it, as far as `enough`.
 */
function countParts(
  node: UiNode,
  enough: number,
  tier: QualityTier,
  views?: ReadonlyMap<UiNode, View>,
): number {
  const { paint, text, image, icon, shadows, labels, drawing, vector, material, inherited } = node;
  let n =
    Number(Boolean(image || material)) +
    Number(Boolean(icon)) +
    Number(Boolean(drawing)) +
    Number(Boolean(vector));
  const hasBox = paint.background[3] > 0 || node.gradient !== undefined || hasBoxBorder(node);
  if (hasBox) n += 1;
  if (tier !== "low" && node.backdropBlur > 0) n += 1;
  if (shadows) {
    for (let i = 0; i < shadows.length; i++) {
      if (shadows[i]!.color[3] > 0) {
        n += 1;
        if (n >= enough) return n;
      }
    }
  }
  n += Number(paint.outlineWidth > 0 && paint.outlineColor[3] > 0);
  if (text) {
    const view = views?.get(node);
    const needsTwo =
      Boolean(inherited?.shadow && inherited.shadow.color[3] > 0) &&
      !canCombineShadowedText(node, view, tier);
    n += needsTwo ? 2 : 1;
  }
  if (labels) n += 2;
  for (const child of node.painted) {
    if (n >= enough) break;
    if (child.layout.display === "none" || child.concealed || child.paint.opacity <= 0) continue;
    if (!node.ui.shared.flying.has(child)) n += countParts(child, enough - n, tier, views);
  }
  return n;
}

function classifyGroupReason(node: UiNode, view: View, tier: QualityTier): string {
  if (tier !== "low" && node.backdropBlur > 0) return "backdrop-blur";
  if (node.text && view.text?.hasGlyphOverlap) return "overlapping-glyphs";
  if (node.text && (view.text?.hasDecorations || node.text.options.markup)) {
    return "decorated-shadowed-text";
  }
  return "multi-part-group";
}

function resolveIconSource(
  node: UiNode,
  resolve: IconResolver | undefined,
  name: string,
): IconShape | number | undefined {
  const custom = resolve?.(name);
  if (typeof custom === "string") return node.ui.services.texture(custom);
  return custom;
}

class UiSync implements PixiSync {
  private readonly root = new Container({ label: "ui" });
  private readonly views = new Map<UiNode, View>();
  private readonly textNodes = new Set<UiNode>();
  private readonly dirtyTexts = new Set<UiNode>();
  private readonly animatedTexts = new Set<UiNode>();
  private readonly activeMaterials = new Set<UiNode>();
  private readonly dirtyScopes = new Set<UiNode>();
  /**
   * Nodes with a texture, also hidden ones, and what they were painted with: nothing while it loads. What is not asked for
   * in a frame may be freed.
   */
  private readonly images = new Map<UiNode, ShownImage>();
  /** Nodes that are lit up, and those that were a moment ago. */
  private readonly flashing = new Set<UiNode>();
  /** Above everything: elements on their way from one screen to another, each in a holder that stands in for its parents. */
  private readonly air = new Container({ label: "shared" });
  private readonly holders = new Map<UiNode, Container>();
  private readonly resizedScratch: UiNode[] = [];
  private readonly liftMatrix = new Matrix();
  private readonly radiiScratch: [number, number, number, number] = [0, 0, 0, 0];
  private readonly bordersScratch: [number, number, number, number] = [0, 0, 0, 0];
  private readonly orderScratch: Container[] = [];
  private readonly textBoundsScratch = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  private readonly materialEnv: UiMaterialEnv;
  private readonly textPaintScratch: {
    color: number;
    alpha: number;
    visibleCharacters: number;
    outlineWidth: number | undefined;
    outlineColor: number | undefined;
    shadowX: number | undefined;
    shadowY: number | undefined;
    shadowColor: number | undefined;
    shadowAlpha: number | undefined;
    combineShadow: boolean;
    revealEffect: TypewriterRevealEffect | undefined;
    revealDuration: number | undefined;
    revealStarts: ReadonlyMap<number, number> | undefined;
    revealVersion: number | undefined;
    resolveIcon: ((name: string) => IconShape | number | undefined) | undefined;
  } = {
    color: 0xffffff,
    alpha: 1,
    visibleCharacters: -1,
    outlineWidth: undefined,
    outlineColor: undefined,
    shadowX: undefined,
    shadowY: undefined,
    shadowColor: undefined,
    shadowAlpha: undefined,
    combineShadow: false,
    revealEffect: undefined,
    revealDuration: undefined,
    revealStarts: undefined,
    revealVersion: undefined,
    resolveIcon: undefined,
  };
  private activeTextNode: UiNode | undefined;
  private readonly textIconResolver = (name: string): IconShape | number | undefined => {
    const node = this.activeTextNode;
    if (!node) return undefined;
    return (
      resolveIconSource(node, node.text?.resolveIcon, name) ??
      resolveIconSource(node, node.ui.resolveIcon, name) ??
      (Object.hasOwn(icons, name) ? icons[name as IconName] : undefined)
    );
  };
  private readonly unregisterKeepalive: (() => void) | undefined;
  private density = 0;
  private lastTier: QualityTier | undefined;
  private fontVersion = -1;
  private activeBackdropBlurs = 0;
  lastPlacements = 0;
  lastSyncMs = 0;

  constructor(
    private readonly app: App,
    layer: Container,
    private readonly textureOf: PixiSyncContext["textureOf"],
    private readonly textureVersion: (handle: number) => number,
    shaderOf: PixiSyncContext["shaderOf"],
    private readonly rendererOf: () => Renderer | undefined,
    private readonly text: PixiTextApi,
    zIndex = 2 ** 40,
  ) {
    this.materialEnv = {
      app,
      textureOf,
      textureVersion,
      shaderOf,
      rendererOf,
      activeMaterials: this.activeMaterials,
      images: this.images,
    };
    // Above the sprites and labels a game may have on the same layer.
    this.root.zIndex = zIndex;
    layer.addChild(this.root);
    this.unregisterKeepalive = text.registerKeepalive?.(() => {
      for (const node of this.textNodes) {
        const view = this.views.get(node);
        const tv = view?.text;
        if (!tv || !view.wasVisible) continue;
        if (!tv.retainAtlasResources()) {
          this.dirtyTexts.add(node);
        }
      }
    });
  }

  needsBackdropTarget(): boolean {
    return this.activeBackdropBlurs > 0;
  }

  onCanvasResize(): void {
    this.update();
  }

  update(): void {
    const renderer = this.rendererOf();
    const diag = renderer ? activeDiagnostic(renderer) : undefined;
    const syncStart = diag ? performance.now() : 0;
    const ui = this.app.get(UiApi);
    ui.renderSynced = true;
    const render = this.app.get(Render);
    const { scale } = ui.viewport();
    const density = scale * render.size.pixelRatio;
    const tier = render.quality;
    const everything = density !== this.density || tier !== this.lastTier;
    this.density = density;
    if (everything) this.clipRaster.drawingOutset = SmoothMesh.maxOutset / rimScale(density);
    this.lastTier = tier;
    this.root.scale.set(scale);

    const fontChanged = ui.text.version !== this.fontVersion;
    this.fontVersion = ui.text.version;

    const resized = this.resizedScratch;
    resized.length = 0;
    for (const [node, shown] of this.images) {
      const { image } = node;
      if (!image || image.texture === 0) {
        this.images.delete(node);
        continue;
      }
      const current = this.textureOf(image.texture);
      const width = current?.width ?? 0;
      const height = current?.height ?? 0;
      const version = this.textureVersion(image.texture);
      const sizeChanged =
        current !== undefined && (image.width !== width || image.height !== height);
      if (
        current === shown.texture &&
        width === shown.width &&
        height === shown.height &&
        version === shown.version &&
        !sizeChanged
      ) {
        continue;
      }
      if (sizeChanged) resized.push(node);
      node.paintDirty = true;
      for (let p = node.parent; p; p = p.parent) p.childPaintDirty = true;
    }
    if (resized.length > 0) ui.refreshImages(resized);

    this.dirtyScopes.clear();
    this.visit(
      ui.root,
      everything,
      undefined,
      false,
      undefined,
      false,
      false,
      ui.root,
      false,
      false,
    );

    const { container } = this.viewOf(ui.root);
    if (container.parent !== this.root) this.root.addChild(container, this.air);
    this.lift(ui.shared.flying);

    if (everything || fontChanged) {
      for (const node of this.textNodes) this.dirtyTexts.add(node);
    }
    for (const node of this.animatedTexts) this.dirtyTexts.add(node);

    for (const node of this.dirtyTexts) {
      const view = this.views.get(node);
      if (!view) {
        this.dirtyTexts.delete(node);
        this.animatedTexts.delete(node);
        continue;
      }
      if (!view.wasVisible) {
        this.dirtyTexts.delete(node);
        continue;
      }
      // Not styled yet (made in a subtree already on its way out, which styling skips): nothing to lay it out
      // with, so it stays dirty until it has a style or its view goes.
      if (!node.styled || !node.inherited) continue;
      const { text, labels } = view;
      if (labels && node.labels) {
        labels.update(node.labels, scale, density, ui.text.version);
      }
      if (text && node.text) {
        const hadSegments = text.segments.length > 0;
        const prevAnimated = text.animated;
        const inlineChanged = this.drawText(node, view, text, scale * screenScale(node), ui.time);
        text.activeClip = view.withinClip;
        // Glyph collection can change the isolation decision for any translucent ancestor.
        const combine = canCombineShadowedText(node, view, tier);
        if (combine !== this.textPaintScratch.combineShadow) {
          this.drawText(node, view, text, scale * screenScale(node), ui.time);
          for (let owner: UiNode | null = node; owner; owner = owner.parent) {
            if (owner.paint.opacity >= 1 || owner.opacityMode === "cascade") continue;
            const target = this.views.get(owner)!;
            const before = target.fade;
            this.fade(owner, target);
            if (before === target.fade) continue;
            if (target.fade) target.scope ??= new UiScope();
            else if (target.scope && owner.parent && !ui.shared.flying.has(owner) && !target.clip) {
              target.scope.destroy();
              target.scope = undefined;
            }
            this.arrange(owner, target);
            markEnclosingScopeDirty(owner, ui.shared.flying, this.views, this.dirtyScopes);
            if (owner.parent)
              markEnclosingScopeDirty(owner.parent, ui.shared.flying, this.views, this.dirtyScopes);
          }
        }
        if (text.animated) this.animatedTexts.add(node);
        else this.animatedTexts.delete(node);
        if (text.ready && !text.settling) this.dirtyTexts.delete(node);
        writeTextBounds(node, text, this.textBoundsScratch);
        const tb = this.textBoundsScratch;
        if (
          inlineChanged ||
          tb.minX !== view.textMinX ||
          tb.minY !== view.textMinY ||
          tb.maxX !== view.textMaxX ||
          tb.maxY !== view.textMaxY ||
          text.segments.length > 0 !== hadSegments ||
          text.animated !== prevAnimated
        ) {
          view.textMinX = tb.minX;
          view.textMinY = tb.minY;
          view.textMaxX = tb.maxX;
          view.textMaxY = tb.maxY;
          markEnclosingScopeDirty(node, ui.shared.flying, this.views, this.dirtyScopes);
        }
      } else if (!node.labels) {
        this.dirtyTexts.delete(node);
      }
    }

    for (const node of this.activeMaterials) {
      const view = this.views.get(node);
      if (!view || !node.material) {
        this.activeMaterials.delete(node);
        continue;
      }
      if (!view.wasVisible) continue;
      if (node.image) {
        if (refreshImageMaterial(node, view, this.materialEnv)) {
          markEnclosingScopeDirty(node, ui.shared.flying, this.views, this.dirtyScopes);
        }
      } else if (refreshBoxMaterial(node, view, this.materialEnv)) {
        this.arrange(node, view);
        markEnclosingScopeDirty(node, ui.shared.flying, this.views, this.dirtyScopes);
      }
    }

    while (this.dirtyScopes.size > 0) {
      const next = this.dirtyScopes.values().next().value;
      if (!next) break;
      bucketScope(next, ui.shared.flying, this.views, this.dirtyScopes);
    }

    for (const node of this.flashing) {
      const { flash } = node.paint;
      this.light(node, toAbgr(flash));
      if (flash[3] <= 0) this.flashing.delete(node);
    }

    ui.resetGroups();

    this.lastPlacements = ui.lastPlacements;
    if (diag) {
      const syncMs = Math.max(0, performance.now() - syncStart);
      this.lastSyncMs = syncMs;
      diag.onUiSync(ui.lastPlacements, syncMs, ui.diagnostics);
    } else {
      this.lastSyncMs = 0;
    }
  }

  dispose(): void {
    this.unregisterKeepalive?.();
    for (const node of this.views.keys()) this.remove(node);
    this.root.destroy();
    this.dirtyTexts.clear();
    this.animatedTexts.clear();
    this.textNodes.clear();
    this.activeMaterials.clear();
    this.dirtyScopes.clear();
    this.activeBackdropBlurs = 0;
  }

  private viewOf(node: UiNode): View {
    let view = this.views.get(node);
    if (!view) {
      view = {
        container: new Container({ label: node.name }),
        dropShadows: [],
        insetShadows: [],
        backdropBlur: undefined,
        box: undefined,
        outline: undefined,
        icon: undefined,
        vectorSdf: undefined,
        parts: {},
        vectorMeshes: [],
        materialParams: undefined,
        materialSize: undefined,
        materialSourceRect: undefined,
        materialCustom: undefined,
        imageBoxLocalUv: false,
        text: undefined,
        inlineBgSdfs: [],
        inlineFgSdfs: [],
        textMinX: Number.NaN,
        textMinY: Number.NaN,
        textMaxX: Number.NaN,
        textMaxY: Number.NaN,
        labels: undefined,
        fade: undefined,
        scope: undefined,
        clip: undefined,
        wasVisible: false,
        hasSkew: false,
        cascadesOpacity: false,
        clipState: undefined,
        revealClipState: undefined,
        withinClip: undefined,
        within: undefined,
        reveal: undefined,
        window: undefined,
        children: [],
      };
      this.views.set(node, view);
    }
    return view;
  }

  /** Only goes where something changed. */
  private visit(
    node: UiNode,
    everything: boolean,
    outerCut: Cut | undefined,
    recut: boolean,
    outerClip: UiClipState | undefined,
    reclip: boolean,
    ancestorRotated: boolean,
    currentScopeNode: UiNode,
    reLayer: boolean,
    hiddenAncestor: boolean,
  ): void {
    const known = this.views.has(node);
    if (!node.styled || !node.inherited) {
      if (known) {
        const view = this.views.get(node)!;
        const wasVisible = view.wasVisible;
        if (view.backdropBlur?.visible) {
          view.backdropBlur.visible = false;
          this.activeBackdropBlurs = Math.max(0, this.activeBackdropBlurs - 1);
        }
        view.container.visible = false;
        view.wasVisible = false;
        if (wasVisible) {
          markEnclosingScopeDirty(
            currentScopeNode,
            node.ui.shared.flying,
            this.views,
            this.dirtyScopes,
          );
        }
      }
      this.dirtyTexts.delete(node);
      return;
    }
    const view = this.viewOf(node);
    const { container } = view;
    const prevContainerVisible = container.visible;
    const prevWasVisible = view.wasVisible;
    const dirty = everything || node.paintDirty || !known;
    const below = everything || node.childPaintDirty || !known;
    node.paintDirty = false;
    node.childPaintDirty = false;

    const prevScaleX = container.scale.x;
    const prevScaleY = container.scale.y;
    const cascade = node.opacityMode === "cascade" && node.paint.opacity < 1;
    const cascadeChanged = view.cascadesOpacity !== cascade;
    view.cascadesOpacity = cascade;
    const prevFade = view.fade;
    const prevClip = view.clip;
    const prevBlur = view.backdropBlur?.visible ?? false;
    const selfRotated =
      ancestorRotated || Math.abs(drawnRotation(node)) > 1e-4 || Math.abs(node.paint.skewX) > 1e-4;
    if (dirty) this.paint(node, view);
    const scaleChanged =
      everything ||
      Math.abs(container.scale.x - prevScaleX) > 1e-5 ||
      Math.abs(container.scale.y - prevScaleY) > 1e-5;
    const visibilityChanged = container.visible !== prevContainerVisible;

    const revealCutRes = updateCut(
      node,
      view,
      "reveal",
      node.paint.reveal < 1,
      outerCut,
      this.snap,
    );
    const withinCut = revealCutRes.cut;
    const revealCutChanged = revealCutRes.changed;
    const cut = recut || revealCutChanged || withinCut !== view.within;
    view.within = withinCut;

    const revealClip = updateRevealClip(node, view, selfRotated, outerClip, this.snap);
    const withinClip = revealClip ?? outerClip;
    const clipChanged = reclip || withinClip !== view.withinClip;
    view.withinClip = withinClip;

    if (dirty || cut) {
      for (const name of MESH_PARTS) {
        const part = view.parts[name];
        if (part && name !== "drawing") setCut(part.mesh, withinCut, cut);
      }
    }
    if (dirty || clipChanged) {
      this.applyClipToView(view, withinClip);
    }

    const nodeVisible = !hiddenAncestor && container.visible;
    view.wasVisible = nodeVisible;
    const becameVisible = nodeVisible && !prevWasVisible;

    if ((dirty || scaleChanged || becameVisible) && (node.text || node.labels)) {
      this.dirtyTexts.add(node);
    }

    const clips =
      node.clip && container.visible
        ? clipping(node, selfRotated, container, this.root, withinClip, this.clipRaster)
        : "nothing";
    node.clipMode = clips;
    // Images are cut to the window in both modes: in "sdf" only boxes and text clip analytically, and a mesh sticking
    // out next to such a box would otherwise be drawn whole
    const windowCutRes = updateCut(
      node,
      view,
      "window",
      clips === "cut" || clips === "sdf",
      withinCut,
      this.snap,
    );
    const insideCut = windowCutRes.cut;
    const insideCutChanged = windowCutRes.changed;
    const clipOwnership = resolveClipOwnership(
      node,
      view,
      selfRotated,
      clips,
      container.visible,
      withinClip,
      this.snap,
    );
    const insideSdfClip = clipOwnership.clip;
    const childReclip = clipChanged || clipOwnership.fadeChanged;

    if (dirty || below) this.fade(node, view);
    updateMask(node, view, clips === "mask", this.snap);

    const { flying } = node.ui.shared;
    const isScopeRoot =
      node.parent === null ||
      flying.has(node) ||
      view.fade !== undefined ||
      view.clip !== undefined;
    const hadScope = view.scope !== undefined;
    if (isScopeRoot) {
      view.scope ??= new UiScope();
    } else if (view.scope) {
      view.scope.destroy();
      view.scope = undefined;
    }
    const scopeNode = isScopeRoot ? node : currentScopeNode;
    const scopeToggled = hadScope !== (view.scope !== undefined);

    const structureToggled =
      scopeToggled ||
      prevFade !== view.fade ||
      prevClip !== view.clip ||
      prevBlur !== (view.backdropBlur?.visible ?? false);

    if (
      dirty ||
      below ||
      cut ||
      insideCutChanged ||
      clipChanged ||
      childReclip ||
      scaleChanged ||
      structureToggled ||
      visibilityChanged ||
      nodeVisible !== prevWasVisible ||
      reLayer ||
      reclip
    ) {
      for (let i = 0; i < node.painted.length; i++) {
        const child = node.painted[i]!;
        const isFlying = flying.has(child);
        if (!isFlying && child.styled && child.inherited) {
          const childView = this.viewOf(child);
          if (childView.container.parent !== view.container) {
            view.container.addChild(childView.container);
          }
        }
        const childCut = isFlying ? undefined : insideCut;
        const childClip = isFlying ? undefined : insideSdfClip;
        this.visit(
          child,
          everything || scaleChanged || cascadeChanged,
          childCut,
          cut || insideCutChanged,
          childClip,
          childReclip,
          selfRotated,
          isFlying ? child : scopeNode,
          reLayer || scopeToggled,
          !nodeVisible && !isFlying,
        );
      }
    }
    if (dirty || structureToggled) this.arrange(node, view);
    if (
      dirty ||
      structureToggled ||
      visibilityChanged ||
      nodeVisible !== prevWasVisible ||
      clipChanged ||
      becameVisible ||
      scaleChanged
    ) {
      markEnclosingScopeDirty(scopeNode, flying, this.views, this.dirtyScopes);
      if (isScopeRoot && currentScopeNode !== node) {
        markEnclosingScopeDirty(currentScopeNode, flying, this.views, this.dirtyScopes);
      }
    }
  }

  private applyClipToView(view: View, clip: UiClipState | undefined): void {
    for (let i = 0; i < view.dropShadows.length; i++) view.dropShadows[i]!.activeClip = clip;
    for (let i = 0; i < view.insetShadows.length; i++) view.insetShadows[i]!.activeClip = clip;
    if (view.backdropBlur) view.backdropBlur.activeClip = clip;
    if (view.box) view.box.activeClip = clip;
    if (view.icon) view.icon.activeClip = clip;
    if (view.vectorSdf) view.vectorSdf.activeClip = clip;
    if (view.outline) view.outline.activeClip = clip;
    if (view.text) view.text.activeClip = clip;
    for (let i = 0; i < view.inlineBgSdfs.length; i++) view.inlineBgSdfs[i]!.activeClip = clip;
    for (let i = 0; i < view.inlineFgSdfs.length; i++) view.inlineFgSdfs[i]!.activeClip = clip;
    for (let i = 0; i < MESH_PARTS.length; i++) {
      view.parts[MESH_PARTS[i]!]?.setUiClip(clip);
    }
    for (let i = 0; i < view.vectorMeshes.length; i++) {
      view.vectorMeshes[i]!.setUiClip(clip);
    }
  }

  /** Lift past ancestor fades and clips while respecting explicit subtree visibility. */
  private lift(flying: ReadonlySet<UiNode>): void {
    for (const [node, holder] of this.holders) {
      if (flying.has(node)) continue;
      this.holders.delete(node);
      holder.destroy();
    }
    for (const node of flying) {
      const matrix = this.liftMatrix.identity();
      let concealed = false;
      for (let n = node.parent; n; n = n.parent) {
        concealed ||= n.concealed;
        const { container } = this.viewOf(n);
        container.updateLocalTransform();
        matrix.prepend(container.localTransform);
      }
      let holder = this.holders.get(node);
      if (!holder) {
        holder = this.air.addChild(new Container());
        holder.addChild(this.viewOf(node).container);
        this.holders.set(node, holder);
        this.dirtyScopes.add(node);
      }
      holder.visible = !concealed;
      holder.setFromMatrix(matrix);
    }
  }

  private light(node: UiNode, flash: number): void {
    const view = this.views.get(node);
    if (!view) return;
    if (view.box) view.box.flash = flash;
    for (let i = 0; i < view.insetShadows.length; i++) view.insetShadows[i]!.flash = flash;
    if (view.icon) view.icon.flash = flash;
    if (view.vectorSdf) view.vectorSdf.flash = flash;
    if (view.outline) view.outline.flash = flash;
    for (const part of MESH_PARTS) {
      const drawn = view.parts[part];
      if (!drawn || drawn.mesh.flash === flash) continue;
      setFlash(drawn.mesh, flash);
      if (part === "image") paintImage(node, view, this.materialEnv);
      if (part === "material") paintMaterial(node, view, this.materialEnv);
      if (part === "drawing") paintDrawing(node, view, this.density);
    }
    for (let i = 0; i < view.vectorMeshes.length; i++) {
      const drawn = view.vectorMeshes[i]!;
      if (drawn.mesh.flash === flash) continue;
      setFlash(drawn.mesh, flash);
    }
    if (view.vectorMeshes.length > 0 && node.vector) {
      paintVector(node, view, this.density);
    }
    if (view.text) view.text.flash = flash;
    for (let i = 0; i < view.inlineBgSdfs.length; i++) view.inlineBgSdfs[i]!.flash = flash;
    for (let i = 0; i < view.inlineFgSdfs.length; i++) view.inlineFgSdfs[i]!.flash = flash;
    for (const child of node.painted) {
      if (child.paint.flash[3] <= 0) this.light(child, flash);
    }
  }

  private remove(node: UiNode): void {
    const view = this.views.get(node);
    if (!view) return;
    this.views.delete(node);
    this.images.delete(node);
    this.flashing.delete(node);
    this.textNodes.delete(node);
    this.dirtyTexts.delete(node);
    this.animatedTexts.delete(node);
    this.activeMaterials.delete(node);
    this.dirtyScopes.delete(node);
    if (view.backdropBlur?.visible)
      this.activeBackdropBlurs = Math.max(0, this.activeBackdropBlurs - 1);
    for (const child of view.children) this.remove(child);
    for (const s of view.dropShadows) s.destroy();
    for (const s of view.insetShadows) s.destroy();
    for (const s of view.inlineBgSdfs) s.destroy();
    for (const s of view.inlineFgSdfs) s.destroy();
    view.backdropBlur?.destroy();
    view.box?.destroy();
    view.outline?.destroy();
    view.icon?.destroy();
    view.vectorSdf?.destroy();
    for (const name of MESH_PARTS) {
      view.parts[name]?.destroy();
    }
    for (let i = 0; i < view.vectorMeshes.length; i++) {
      view.vectorMeshes[i]!.destroy();
    }
    view.vectorMeshes.length = 0;
    if (view.text?.parentRenderLayer) view.text.parentRenderLayer.detach(view.text);
    view.text?.destroy();
    if (view.scope) {
      view.scope.destroy();
      view.scope = undefined;
    }
    view.labels?.destroy();
    view.clip?.destroy();
    if (view.fade) {
      view.container.removeEffect(view.fade);
      view.fade.destroy();
      view.fade = undefined;
    }
    view.container.destroy();
  }

  private readonly snap = (v: number): number => Math.round(v * this.density) / this.density;
  private readonly clipRaster = { snap: this.snap, moving, drawingOutset: 0 };

  private paint(node: UiNode, view: View): void {
    const { paint } = node;
    const { container } = view;
    const sx = drawnScaleX(node);
    const sy = drawnScaleY(node);
    const wasBlurActive = view.backdropBlur?.visible ?? false;
    container.visible =
      node.layout.display !== "none" &&
      !node.concealed &&
      paint.opacity > 0 &&
      sx !== 0 &&
      sy !== 0;
    if (paint.flash[3] > 0) this.flashing.add(node);
    writeOriginInParent(node, originScratch);
    const ox = originScratch.x;
    const oy = originScratch.y;
    const inMotion = moving(node);
    const x = inMotion ? ox : this.snap(ox);
    const y = inMotion ? oy : this.snap(oy);
    const width = inMotion ? drawnWidth(node) : this.snap(ox + drawnWidth(node)) - x;
    const height = inMotion ? drawnHeight(node) : this.snap(oy + drawnHeight(node)) - y;
    container.pivot.set(width / 2, height / 2);
    container.position.set(x + width / 2, y + height / 2);
    container.scale.set(sx, sy);
    container.rotation = drawnRotation(node);
    if (paint.skewX !== 0 || view.hasSkew) {
      container.skew.set(paint.skewX, 0);
      view.hasSkew = paint.skewX !== 0;
    }
    if (!container.visible) {
      if (wasBlurActive && view.backdropBlur) {
        view.backdropBlur.visible = false;
        this.activeBackdropBlurs = Math.max(0, this.activeBackdropBlurs - 1);
      }
      return;
    }

    writeNodeRadii(node, width, height, this.radiiScratch);
    const rTL = this.radiiScratch[0];
    const rTR = this.radiiScratch[1];
    const rBR = this.radiiScratch[2];
    const rBL = this.radiiScratch[3];
    writeNodeBorders(node, this.bordersScratch);
    const bTop = this.bordersScratch[0];
    const bRight = this.bordersScratch[1];
    const bBottom = this.bordersScratch[2];
    const bLeft = this.bordersScratch[3];
    const tier = this.app.get(Render).quality;

    // 1. Drop & inset analytic Gaussian erf shadows.
    paintShadows(node, view, width, height, rTL, rTR, rBR, rBL, bTop, bRight, bBottom, bLeft);

    // 2. Backdrop blur (QualityTier-gated; low tier disables and falls back to backdropFallback tint).
    const wantBlur = node.backdropBlur > 0 && tier !== "low" && width > 0 && height > 0;
    if (wantBlur) {
      const blurNode = (view.backdropBlur ??= new UiBackdropBlurNode("backdropBlur"));
      blurNode.boxW = width;
      blurNode.boxH = height;
      blurNode.rTL = rTL;
      blurNode.rTR = rTR;
      blurNode.rBR = rBR;
      blurNode.rBL = rBL;
      blurNode.blurRadius = node.backdropBlur;
      blurNode.visible = true;
      if (!wasBlurActive) this.activeBackdropBlurs++;
    } else if (view.backdropBlur) {
      if (wasBlurActive) this.activeBackdropBlurs = Math.max(0, this.activeBackdropBlurs - 1);
      view.backdropBlur.visible = false;
    }

    // 3. Combined analytic SDF Box (fill / gradient + per-corner radii + per-side borders).
    paintBox(node, view, width, height, rTL, rTR, rBR, rBL, bTop, bRight, bBottom, bLeft, tier);

    // 4. Outer focus / outline ring.
    paintOutline(node, view, width, height, rTL, rTR, rBR, rBL);

    // 5. Analytic SDF vector stroke icon.
    paintIcon(node, view, width, height, this.snap);

    paintImage(node, view, this.materialEnv);
    paintMaterial(node, view, this.materialEnv, width, height);
    paintDrawing(node, view, this.density);
    paintVector(node, view, this.density);
    if (node.text) {
      if (!view.text) view.text = this.text.createUiNode();
      this.textNodes.add(node);
      this.dirtyTexts.add(node);
    }
    if (node.labels) {
      view.labels ??= new UiLabels(this.text);
      this.textNodes.add(node);
      this.dirtyTexts.add(node);
      this.animatedTexts.add(node);
    }
  }

  /** Puts scene-graph parts and scope bucket layers in clean order. */
  private arrange(node: UiNode, view: View): void {
    const { container, parts, text, labels } = view;
    for (let i = 0; i < view.children.length; i++) {
      const child = view.children[i]!;
      if (!node.painted.includes(child)) this.remove(child);
    }
    view.children = node.painted;
    const order = this.orderScratch;
    order.length = 0;
    for (let i = 0; i < view.dropShadows.length; i++) {
      const s = view.dropShadows[i]!;
      if (s.visible) order.push(s);
    }
    if (view.backdropBlur?.visible) order.push(view.backdropBlur);
    if (view.box?.visible) order.push(view.box);
    for (let i = 0; i < view.insetShadows.length; i++) {
      const s = view.insetShadows[i]!;
      if (s.visible) order.push(s);
    }
    for (let i = 0; i < MESH_PARTS.length; i++) {
      const mesh = parts[MESH_PARTS[i]!]?.mesh;
      if (mesh) order.push(mesh);
    }
    if (view.icon?.visible) order.push(view.icon);
    if (view.vectorSdf?.visible) order.push(view.vectorSdf);
    for (let i = 0; i < view.vectorMeshes.length; i++) {
      const mesh = view.vectorMeshes[i]!.mesh;
      if (mesh.visible) order.push(mesh);
    }
    for (let i = 0; i < view.inlineBgSdfs.length; i++) {
      const s = view.inlineBgSdfs[i]!;
      if (s.visible) order.push(s);
    }
    if (text) order.push(text);
    for (let i = 0; i < view.inlineFgSdfs.length; i++) {
      const s = view.inlineFgSdfs[i]!;
      if (s.visible) order.push(s);
    }
    if (labels) order.push(labels.container);
    const { flying } = node.ui.shared;
    for (let i = 0; i < node.painted.length; i++) {
      const child = node.painted[i]!;
      if (!flying.has(child)) {
        const childView = this.viewOf(child);
        if (!child.styled || !child.inherited) childView.container.visible = false;
        order.push(childView.container);
      }
    }
    if (view.clip) order.push(view.clip.container);
    if (view.outline?.visible) order.push(view.outline);
    if (view.scope) {
      const { buckets } = view.scope;
      for (let i = 0; i < buckets.length; i++) {
        order.push(buckets[i]!.layer);
      }
    }
    const { children } = container;
    if (children.length === order.length) {
      let same = true;
      for (let i = 0; i < order.length; i++) {
        if (children[i] !== order[i]) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    container.removeChildren();
    if (order.length > 0) container.addChild(...order);
  }

  /** What overlaps must not show through, unless `opacityMode === "cascade"` opts into zero-RT alpha multiplication. */
  private fade(node: UiNode, view: View): void {
    const { container } = view;
    const opacity = v2.clamp(node.paint.opacity, 0, 1);
    const tier = this.app.get(Render).quality;
    const asOne =
      node.opacityMode !== "cascade" &&
      opacity > 0 &&
      opacity < 1 &&
      container.visible &&
      countParts(node, 2, tier, this.views) > 1;
    container.alpha = asOne ? 1 : opacity;
    node.canvasGroup = asOne;
    if (asOne) {
      if (!view.fade) {
        view.fade = new CanvasGroup(opacity);
        container.addEffect(view.fade);
      } else {
        view.fade.alpha = opacity;
      }
      view.fade.owner = node;
      view.fade.reason = classifyGroupReason(node, view, tier);
    } else {
      if (view.fade) {
        container.removeEffect(view.fade);
        view.fade.destroy();
        view.fade = undefined;
      }
    }
  }

  private drawText(
    node: UiNode,
    view: View,
    text: UiTextView,
    scale: number,
    time: number,
  ): boolean {
    const { paint } = node;
    // The caller only draws styled nodes.
    const inherited = node.inherited!;
    if (!node.text) return false;
    const layout = node.disposed ? (node.text.layout ?? textLayoutOf(node)) : textLayoutOf(node);
    const { outline, shadow } = inherited;
    const { layout: s } = node;
    const padX = this.snap(s.padding.left + s.border.left);
    const padY = this.snap(s.padding.top + s.border.top);
    text.position.set(padX, padY);
    const p = this.textPaintScratch;
    p.color = toRgbNumber(paint.color);
    p.alpha = paint.color[3];
    p.visibleCharacters = node.text.visibleCharacters;
    p.outlineWidth = outline?.width;
    p.outlineColor = outline ? toRgbNumber(outline.color) : undefined;
    p.shadowX = shadow?.x;
    p.shadowY = shadow?.y;
    p.shadowColor = shadow ? toRgbNumber(shadow.color) : undefined;
    p.shadowAlpha = shadow?.color[3];
    const tier = this.app.get(Render).quality;
    p.combineShadow = canCombineShadowedText(node, view, tier);
    p.revealEffect = node.text.revealEffect;
    p.revealDuration = node.text.revealDuration;
    p.revealStarts = node.text.revealStarts;
    p.revealVersion = node.text.revealVersion;
    p.resolveIcon = this.textIconResolver;

    const prevBuild = text.buildCount;
    this.activeTextNode = node;
    text.draw(layout, p, scale, time);
    this.activeTextNode = undefined;
    if (text.buildCount === prevBuild) return false;
    const inlineRes = syncInlineSdfs(node, view, text, padX, padY);
    if (inlineRes.arrangeNeeded) this.arrange(node, view);
    return inlineRes.inlineChanged;
  }
}

/** Draws the interface of `uiPlugin`. Add it after `pixiText`. */
export function pixiUi(options: PixiUiOptions = {}): Plugin {
  return {
    name: "render-pixi.ui",
    requires: ["render", "render-pixi.text", "ui"],
    build(b) {
      b.startup((app) => {
        const render = app.get(Render);
        if (!(render instanceof PixiRender)) {
          throw new Error("[render-pixi] pixiUi() needs pixiRender() as the render backend");
        }
        const index = render.layers.index(options.layer ?? "ui");
        if (render.layers.defs[index]?.space !== "screen") {
          throw new Error(`[render-pixi] pixiUi: layer "${options.layer}" must be a screen layer`);
        }
        const text = app.get(PixiText);
        render.addSync(
          (ctx) =>
            new UiSync(
              app,
              ctx.layers[index] as Container,
              ctx.textureOf,
              ctx.textureVersion ?? (() => 0),
              ctx.shaderOf,
              ctx.renderer,
              text,
              options.zIndex,
            ),
        );
      });
    },
  };
}
