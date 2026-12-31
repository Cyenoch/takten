import {
  shaderParamSize,
  showsLayer,
  type BatchBreakReason,
  type BatchBreakRecord,
  type FrameSubmissions,
  type GpuBackend,
  type GpuTimingUnavailableReason,
  type PhysicalResourceLedger,
  type QualityTier,
  type RenderFrameDiagnostic,
  type RenderPassRecord,
  type RenderResources,
  type RenderStats,
  type SpatialLightingCost,
  type SpatialGpuStage,
  type SpatialOcclusionDiagnostic,
  type SpatialLightingRequest,
  type View2D,
} from "@takten/render";
import type { EntityId } from "@takten/ecs";
import {
  Bounds,
  Matrix,
  Rectangle,
  type Batch,
  type Container,
  type Mesh,
  type Renderer,
  type Shader,
  type Sprite,
  type TextureSource,
} from "pixi.js";

import { ColorMesh } from "./batchNodes";
import { isBatchedSpriteShader } from "./customUniforms";
import { bytesPerPixel, type FrameCounter } from "./stats";

type DrawKind =
  | "none"
  | "batch"
  | "shaded"
  | "mesh"
  | "canvasGroup"
  | "particle"
  | "custom"
  | "uiSdf"
  | "uiText"
  | "uiBackdropBlur";

export interface PassAttribution {
  readonly view?: {
    readonly world: "game" | "presentation";
    readonly entity: EntityId;
    readonly seat: number;
    readonly destination?: number;
  };
  readonly instances?: number;
  readonly copies?: number;
  readonly resolves?: number;
  readonly shader?: string;
  readonly material?: string;
  readonly uiGroup?: string;
  readonly readers?: readonly string[];
}

interface SpriteOwner {
  readonly ownerEntity?: number;
  readonly ownerWorld?: "game" | "presentation";
  readonly textureHandle?: number;
}

function spriteIdentity(owner: SpriteOwner | undefined, material: string | undefined) {
  if (!owner?.ownerEntity) return;
  return {
    entity: owner.ownerEntity as EntityId,
    world: owner.ownerWorld,
    texture: owner.textureHandle,
    material,
  };
}

interface ActivePass {
  readonly id: string;
  readonly targetName: string;
  readonly targetFormat: string;
  readonly width: number;
  readonly height: number;
  readonly targetBytes: number;
  readonly aliasedFrom: string | undefined;
  readonly physicalId: number | undefined;
  readonly attribution: PassAttribution | undefined;
  readonly startCpuMs: number;
  readonly startDraws: number;
  readonly startVertices: number;
  readonly startTimestampSlot: number;
  localDraws: number;
  localVertices: number;
  reads?: Set<number>;
  models?: Set<string>;
  observedShader: string | undefined;
  observedMaterial: string | undefined;
}

export type PassTimestampRange = {
  readonly startSlot: number;
  readonly endSlot: number;
} & (
  | { readonly passIndex: number; readonly stage?: SpatialGpuStage }
  | { readonly shadow: SpatialLightingCost }
);

const sessions = new WeakMap<Renderer, DiagnosticSession>();

/** Returns the active frame diagnostic recorder for `renderer`, or `undefined` on steady-state frames. */
export function activeDiagnostic(renderer: Renderer): DiagnosticSession | undefined {
  return sessions.get(renderer);
}

function shaderLabel(shader: object | undefined): string {
  if (!shader) return "default";
  if ("name" in shader && typeof shader.name === "string" && shader.name) return shader.name;
  const s = shader as { glProgram?: { name?: string }; gpuProgram?: { name?: string } };
  return s.glProgram?.name ?? s.gpuProgram?.name ?? "shader";
}

function meshVertexCount(mesh: Mesh): number {
  const geo = mesh.geometry as { indices?: { length: number }; positions?: { length: number } };
  if (geo.indices?.length) return geo.indices.length;
  return geo.positions ? Math.floor(geo.positions.length / 2) : 0;
}

export interface DiagnosticSessionOptions {
  readonly submissions?: FrameSubmissions;
  readonly lighting?: SpatialLightingRequest;
  readonly deviceGeneration?: number;
  readonly physicalIdOf?: (source: TextureSource | undefined) => number | undefined;
  readonly ledger?: PhysicalResourceLedger;
}

/**
 * Per-frame diagnostic capture session attached to a `Renderer` only when `requestFrameDiagnostic()`
 * is armed. Restores all temporary Pixi `renderPipes` hooks on `dispose()`.
 */
export class DiagnosticSession {
  readonly passes: RenderPassRecord[] = [];
  readonly batchBreaks: BatchBreakRecord[] = [];
  readonly passTimestampRanges: PassTimestampRange[] = [];
  particles = 0;
  trailPoints = 0;
  culledParticles = 0;
  private readonly particleMeshes: { mesh: ColorMesh; layer: number; count: number }[] = [];
  private readonly particleSprites: { sprite: Sprite; layer: number }[] = [];
  private readonly planarViews: NonNullable<RenderFrameDiagnostic["planar"]>["views"][number][] =
    [];
  private readonly readers = new Map<number, Set<string>>();
  private materialSwitches = 0;
  uiSdfDraws = 0;
  uiTextDraws = 0;
  uiStencilMasks = 0;
  uiCanvasGroups = 0;
  uiBackdropBlurs = 0;
  uiBackdropBlurPasses = 0;
  uiPlacements = 0;
  uiSyncMs = 0;
  uiLayouts: number | undefined;
  uiTextMeasures: number | undefined;
  uiVectorRebuilds: number | undefined;
  uiVectorGeometryBytes: number | undefined;
  uiGroupBytes: number | undefined;
  uiGroupAllocations: readonly {
    readonly nodeId: number;
    readonly width: number;
    readonly height: number;
    readonly format: string;
    readonly reason: string;
    readonly bytes: number;
  }[] = [];
  readonly uiGroups = new Set<string>();

  private activePass: ActivePass | undefined;
  private hasUiSync = false;
  private passDrawIndex = 0;
  private lastTargetSource: TextureSource | undefined;
  private readonly outputs = new Map<TextureSource, string>();
  private pendingReason: { reason: BatchBreakReason; detail: string } | undefined;
  private lastDrawKind: DrawKind = "none";
  private lastBatch: Batch | undefined;
  private lastShader: object | undefined;
  private lastBlendMode: string | undefined;
  private readonly restoreHooks: (() => void)[] = [];
  readonly submissions: FrameSubmissions | undefined;
  readonly lighting: SpatialLightingRequest | undefined;
  /** Run controls only after this frame's counters, timestamps and displayed views are final. */
  inspectLighting?: () => void;
  private readonly deviceGeneration: number;
  private readonly physicalIdOf:
    ((source: TextureSource | undefined) => number | undefined) | undefined;
  private readonly ledger: PhysicalResourceLedger | undefined;

  constructor(
    private readonly renderer: Renderer,
    private readonly counter: FrameCounter | undefined,
    submissionsOrOptions?: FrameSubmissions | DiagnosticSessionOptions,
  ) {
    if (submissionsOrOptions && "world" in submissionsOrOptions) {
      this.submissions = submissionsOrOptions;
      this.deviceGeneration = 0;
    } else {
      this.submissions = submissionsOrOptions?.submissions;
      this.lighting = submissionsOrOptions?.lighting;
      this.deviceGeneration = submissionsOrOptions?.deviceGeneration ?? 0;
      this.physicalIdOf = submissionsOrOptions?.physicalIdOf;
      this.ledger = submissionsOrOptions?.ledger;
    }
    sessions.set(renderer, this);
    this.hookRenderPipes();
  }

  recordOutput(source: TextureSource, handle: number) {
    this.outputs.set(source, `output:${handle}`);
  }

  computeDescriptor() {
    return this.counter?.computeDescriptor?.();
  }

  recordOcclusion(source: GPUBuffer, report: SpatialOcclusionDiagnostic) {
    this.counter?.recordOcclusion?.(source, report);
  }

  timestampSlot(): number | undefined {
    return this.activePass && this.counter?.currentTimestampSlot?.();
  }

  recordStage(stage: SpatialGpuStage, startSlot: number | undefined, shadow?: SpatialLightingCost) {
    if (startSlot === undefined) return;
    const endSlot = this.timestampSlot();
    if (endSlot === undefined || endSlot <= startSlot) return;
    this.passTimestampRanges.push({ startSlot, endSlot, stage, passIndex: this.passes.length });
    // Both reports cover the same work. A second GL boundary would split the pass again.
    if (shadow) this.passTimestampRanges.push({ startSlot, endSlot, shadow });
  }

  recordParticleMesh(mesh: ColorMesh, layer: number, count: number): void {
    this.particleMeshes.push({ mesh, layer, count });
  }

  recordParticleSprite(sprite: Sprite, layer: number): void {
    this.particleSprites.push({ sprite, layer });
  }

  /** Keep the physical reader alive through publication, including later cameras and UI. */
  read(source: TextureSource): void {
    const pass = this.activePass;
    if (!pass || !this.ledger) return;
    const id = this.physicalIdOf?.(source);
    if (id === undefined || pass.reads?.has(id)) return;
    (pass.reads ??= new Set()).add(id);
    const view = pass.attribution?.view;
    const reader = view
      ? `camera:${view.world}:${view.entity}:seat:${view.seat}:${view.destination ?? "screen"}:${pass.id}`
      : `ui:${pass.attribution?.uiGroup ?? pass.id}`;
    let names = this.readers.get(id);
    if (!names) this.readers.set(id, (names = new Set()));
    names.add(reader);
    this.ledger.addReader(id, reader);
  }

  recordModel(path: string): void {
    if (this.activePass) (this.activePass.models ??= new Set()).add(path);
  }

  recordPlanar<T>(view: View2D, target: number | undefined, draw?: () => T): T | undefined {
    const { counter } = this;
    if (!counter) return draw?.();
    const draws = counter.drawCount;
    const vertices = counter.vertexCount;
    const switches = this.materialSwitches;
    const visibility = draw
      ? this.particleVisibility(view)
      : { particlesInView: 0, particlesOutsideView: 0, estimatedParticleCoveragePx: 0 };
    const result = draw?.();
    const viewDraws = counter.drawCount - draws;
    const viewVertices = counter.vertexCount - vertices;
    this.planarViews.push({
      camera: view.camera,
      world: view.cameraWorld ? "presentation" : "game",
      ...(target !== undefined && { target }),
      refreshed: !!draw,
      draws: viewDraws,
      vertices: viewVertices,
      materialSwitches: this.materialSwitches - switches,
      ...visibility,
    });
    return result;
  }

  /** After beforeView has applied parallax. A shared mesh can straddle the viewport. */
  private particleVisibility(view: View2D) {
    let particlesInView = 0;
    let particlesOutsideView = 0;
    const { x, y, width, height } = view.viewport;
    const viewport = new Rectangle(x, y, width, height);
    const bounds = new Bounds();
    const projected = new Matrix();
    let estimatedParticleCoveragePx = 0;
    function sampleBounds() {
      if (!viewport.intersects(bounds.rectangle)) {
        particlesOutsideView++;
        return;
      }
      particlesInView++;
      const w = Math.min(x + width, bounds.maxX) - Math.max(x, bounds.minX);
      const h = Math.min(y + height, bounds.maxY) - Math.max(y, bounds.minY);
      estimatedParticleCoveragePx += w * h;
    }
    const { a, b, c, d, tx, ty } = view.matrix;
    for (const { mesh, layer, count } of this.particleMeshes) {
      if (!mesh.visible || !showsLayer(view, layer)) continue;
      projected.set(a, b, c, d, tx, ty).append(mesh.localTransform);
      for (let offset = 0; offset < 8 * count; offset += 8) {
        bounds.clear();
        bounds.addVertexData(mesh.geometry.positions, offset, offset + 8, projected);
        sampleBounds();
      }
    }
    for (const { sprite, layer } of this.particleSprites) {
      if (!sprite.visible || !showsLayer(view, layer)) continue;
      projected.set(a, b, c, d, tx, ty).append(sprite.localTransform);
      const box = sprite.visualBounds;
      bounds.clear();
      bounds.addFrame(box.minX, box.minY, box.maxX, box.maxY, projected);
      sampleBounds();
    }
    return { particlesInView, particlesOutsideView, estimatedParticleCoveragePx };
  }

  beginPass(
    id: string,
    targetName: string,
    targetFormat: string,
    width: number,
    height: number,
    targetBytes: number,
    aliasedFrom: string | undefined,
    targetSource: TextureSource | undefined,
    attribution?: PassAttribution,
  ): void {
    const startCpuMs = performance.now();
    if (targetSource) targetName = this.outputs.get(targetSource) ?? targetName;
    const startDraws = this.counter?.drawCount ?? 0;
    const startVertices = this.counter?.vertexCount ?? 0;
    const startTimestampSlot =
      this.counter?.beginTimedPass?.() ?? this.counter?.currentTimestampSlot?.() ?? 0;
    const physicalId = this.physicalIdOf?.(targetSource);
    if (attribution?.uiGroup) this.uiGroups.add(attribution.uiGroup);

    if (
      targetSource !== undefined &&
      this.lastTargetSource !== undefined &&
      this.lastTargetSource !== targetSource
    ) {
      this.pendingReason = {
        reason: "render_target_switch",
        detail: `target ${targetName} (${width}x${height})`,
      };
    } else {
      this.pendingReason = {
        reason: "initial",
        detail: `pass ${id} (${targetName})`,
      };
    }
    this.lastTargetSource = targetSource;
    this.lastDrawKind = "none";
    this.lastBatch = undefined;
    this.lastShader = undefined;
    this.lastBlendMode = undefined;
    this.passDrawIndex = 0;

    this.activePass = {
      id,
      targetName,
      targetFormat,
      width,
      height,
      targetBytes,
      aliasedFrom,
      physicalId,
      attribution,
      startCpuMs,
      startDraws,
      startVertices,
      startTimestampSlot,
      localDraws: 0,
      localVertices: 0,
      observedShader: undefined,
      observedMaterial: undefined,
    };
  }

  endPass(): void {
    const pass = this.activePass;
    if (!pass) return;
    this.activePass = undefined;

    const cpuMs = Math.max(0, performance.now() - pass.startCpuMs);
    const counterDraws = this.counter ? this.counter.drawCount - pass.startDraws : 0;
    const counterVertices = this.counter ? this.counter.vertexCount - pass.startVertices : 0;
    const draws = counterDraws > 0 ? counterDraws : pass.localDraws;
    const vertices = counterVertices > 0 ? counterVertices : pass.localVertices;
    const endTimestampSlot =
      this.counter?.endTimedPass?.() ??
      this.counter?.currentTimestampSlot?.() ??
      pass.startTimestampSlot;
    const ledgerReaders =
      pass.physicalId !== undefined ? this.ledger?.readersOf(pass.physicalId) : undefined;
    const readers =
      pass.attribution?.readers ??
      (ledgerReaders && ledgerReaders.length > 0 ? ledgerReaders : undefined);

    const passIndex = this.passes.length;
    this.passes.push({
      id: pass.id,
      targetName: pass.targetName,
      targetFormat: pass.targetFormat,
      width: pass.width,
      height: pass.height,
      draws,
      vertices,
      cpuMs,
      gpuMs: undefined,
      ...(pass.aliasedFrom !== undefined ? { aliasedFrom: pass.aliasedFrom } : {}),
      targetBytes: pass.targetBytes,
      ...(this.deviceGeneration > 0 ? { deviceGeneration: this.deviceGeneration } : {}),
      ...(pass.physicalId !== undefined ? { physicalId: pass.physicalId } : {}),
      ...(pass.attribution?.view !== undefined ? { view: pass.attribution.view } : {}),
      ...(pass.attribution?.instances !== undefined
        ? { instances: pass.attribution.instances }
        : {}),
      ...(vertices > 0 ? { triangles: Math.floor(vertices / 3) } : {}),
      ...(pass.attribution?.copies !== undefined ? { copies: pass.attribution.copies } : {}),
      ...(pass.attribution?.resolves !== undefined ? { resolves: pass.attribution.resolves } : {}),
      ...((pass.attribution?.shader ?? pass.observedShader) !== undefined
        ? { shader: pass.attribution?.shader ?? pass.observedShader }
        : {}),
      ...((pass.attribution?.material ?? pass.observedMaterial) !== undefined
        ? { material: pass.attribution?.material ?? pass.observedMaterial }
        : {}),
      ...(pass.models ? { model: [...pass.models].join(", ") } : {}),
      ...(pass.reads && { reads: [...pass.reads] }),
      ...(pass.attribution?.uiGroup !== undefined ? { uiGroup: pass.attribution.uiGroup } : {}),
      ...(readers !== undefined ? { readers } : {}),
    });
    if (endTimestampSlot > pass.startTimestampSlot) {
      this.passTimestampRanges.push({
        passIndex,
        startSlot: pass.startTimestampSlot,
        endSlot: endTimestampSlot,
      });
    }
  }

  onBatcherExecute(batch: Batch, shader: Shader, split = false): void {
    for (let i = 0; i < batch.textures.count; i++) this.read(batch.textures.textures[i]!);
    let reason: BatchBreakReason;
    let detail: string;

    if (split) {
      reason = "non_opaque_additive";
      detail = `non-opaque target split (${batch.blendMode})`;
    } else if (this.pendingReason) {
      ({ reason, detail } = this.pendingReason);
      this.pendingReason = undefined;
    } else if (
      this.lastDrawKind === "batch" &&
      batch.action === "renderBatch" &&
      this.lastBatch &&
      this.lastBatch.batcher === batch.batcher
    ) {
      if (this.lastBlendMode !== batch.blendMode) {
        reason = "blend_mode";
        detail = `blend ${this.lastBlendMode} -> ${batch.blendMode}`;
      } else if (this.lastBatch.topology !== batch.topology) {
        reason = "pipeline_switch";
        detail = `topology ${this.lastBatch.topology} -> ${batch.topology}`;
      } else {
        reason = "texture_limit";
        detail = `batch exceeded ${batch.batcher.maxTextures} textures`;
      }
    } else if (this.lastDrawKind === "batch" && this.lastShader !== shader) {
      reason = "shader_change";
      detail = `batch shader ${shaderLabel(this.lastShader)} -> ${shaderLabel(shader)}`;
    } else if (this.lastDrawKind === "batch" && this.lastBlendMode !== batch.blendMode) {
      reason = "blend_mode";
      detail = `blend ${this.lastBlendMode} -> ${batch.blendMode}`;
    } else {
      reason = "pipeline_switch";
      detail =
        this.lastDrawKind === "batch"
          ? `batcher ${batch.batcher.name} restart`
          : `pipe ${this.lastDrawKind} -> batch`;
    }

    if (this.activePass && !this.activePass.observedShader) {
      this.activePass.observedShader = shaderLabel(shader);
    }
    const element = batch.elements.find((e) => e._indexStart === batch.start);
    const owner = (element as { renderable?: SpriteOwner } | undefined)?.renderable;
    this.recordDraw(
      reason,
      detail,
      "batch",
      shader,
      batch.blendMode,
      batch,
      batch.size,
      spriteIdentity(owner, "sprite"),
    );
  }

  onShadedExecute(
    def: { readonly name: string } | undefined,
    blendMode: string,
    instances: number,
    owner?: SpriteOwner,
    boundary?: BatchBreakReason,
    sourceSlots?: number,
    ineligible?: BatchBreakRecord["ineligible"],
  ): void {
    let reason: BatchBreakReason;
    let detail: string;

    if (this.pendingReason) {
      ({ reason, detail } = this.pendingReason);
      this.pendingReason = undefined;
    } else if (boundary) {
      reason = boundary;
      detail = `${def?.name}: ${boundary}`;
    } else if (this.lastDrawKind === "shaded") {
      if (this.lastShader !== def) {
        reason = "shader_change";
        detail = `shaded ${shaderLabel(this.lastShader)} -> ${def?.name ?? "shaded"}`;
      } else if (this.lastBlendMode !== blendMode) {
        reason = "blend_mode";
        detail = `shaded ${def?.name ?? "shaded"} blend ${this.lastBlendMode} -> ${blendMode}`;
      } else {
        reason = "texture_limit";
        detail = `shaded ${def?.name ?? "shaded"} texture/map switch`;
      }
    } else {
      reason = "shader_change";
      detail = `shader ${shaderLabel(this.lastShader)} -> ${def?.name ?? "shaded"}`;
    }

    if (this.activePass) {
      this.activePass.observedShader ??= def?.name ?? "shaded";
      this.activePass.observedMaterial ??= def?.name;
    }
    this.recordDraw(reason, detail, "shaded", def, blendMode, undefined, instances * 4, {
      ...spriteIdentity(owner, def?.name),
      sourceSlots,
      ineligible,
    });
  }

  onShadedChunkSplit(def: { readonly name: string } | undefined, owner?: SpriteOwner): void {
    this.recordDraw(
      "instance_limit",
      `shaded ${def?.name ?? "shaded"} UBO chunk split`,
      "shaded",
      def,
      this.lastBlendMode,
      undefined,
      0,
      spriteIdentity(owner, def?.name),
    );
  }

  onCanvasGroupPush(alpha: number, width: number, height: number): void {
    this.pendingReason = {
      reason: "fading_group_filter",
      detail: `CanvasGroup push (alpha=${alpha.toFixed(2)}, ${width}x${height})`,
    };
  }

  onCanvasGroupComposite(alpha: number, width: number, height: number): void {
    this.pendingReason = undefined;
    if (this.activePass?.id === "ui") this.uiCanvasGroups++;
    this.recordDraw(
      "fading_group_filter",
      `CanvasGroup composite (alpha=${alpha.toFixed(2)}, ${width}x${height})`,
      "canvasGroup",
      undefined,
      undefined,
      undefined,
      4,
    );
  }

  onUiSdfExecute(instances: number, blendMode: string): void {
    if (this.activePass?.id === "ui") this.uiSdfDraws++;
    let reason: BatchBreakReason;
    let detail: string;
    if (this.pendingReason) {
      ({ reason, detail } = this.pendingReason);
      this.pendingReason = undefined;
    } else if (this.lastDrawKind === "uiSdf" && this.lastBlendMode !== blendMode) {
      reason = "blend_mode";
      detail = `uiSdf blend ${this.lastBlendMode} -> ${blendMode}`;
    } else {
      reason = "pipeline_switch";
      detail =
        this.lastDrawKind === "uiSdf"
          ? `uiSdf chunk (${instances} primitives)`
          : `pipe ${this.lastDrawKind} -> uiSdf (${instances} primitives)`;
    }
    this.recordDraw(reason, detail, "uiSdf", undefined, blendMode, undefined, instances * 4);
  }

  onUiTextExecute(instances: number, blendMode: string): void {
    if (this.activePass?.id === "ui") this.uiTextDraws++;
    let reason: BatchBreakReason;
    let detail: string;
    if (this.pendingReason) {
      ({ reason, detail } = this.pendingReason);
      this.pendingReason = undefined;
    } else if (this.lastDrawKind === "uiText") {
      reason = this.lastBlendMode !== blendMode ? "blend_mode" : "texture_limit";
      detail = `uiText atlas switch (${instances} glyphs)`;
    } else {
      reason = "pipeline_switch";
      detail = `pipe ${this.lastDrawKind} -> uiText (${instances} glyphs)`;
    }
    this.recordDraw(reason, detail, "uiText", undefined, blendMode, undefined, instances * 4);
  }

  onUiBackdropBlurExecute(width: number, height: number, tier: QualityTier, subpasses = 0): void {
    const inUi = this.activePass?.id === "ui";
    if (inUi) {
      this.uiBackdropBlurs++;
      this.uiBackdropBlurPasses += subpasses;
    }
    this.pendingReason = undefined;
    for (let i = 0; i < subpasses; i++) {
      this.recordDraw(
        "render_target_switch",
        `uiBackdropBlur subpass (${tier}, ${width}x${height})`,
        "uiBackdropBlur",
        undefined,
        "normal",
        undefined,
        4,
      );
    }
    this.recordDraw(
      "render_target_switch",
      `uiBackdropBlur (${tier}, ${width}x${height})`,
      "uiBackdropBlur",
      undefined,
      "normal",
      undefined,
      4,
    );
  }

  onUiSync(
    placements: number,
    syncMs: number,
    details?: {
      readonly layouts: number;
      readonly textMeasures: number;
      readonly vectorRebuilds: number;
      readonly vectorGeometryBytes: number;
      readonly groupBytes: number;
      readonly groups: readonly {
        readonly nodeId: number;
        readonly width: number;
        readonly height: number;
        readonly format: string;
        readonly reason: string;
        readonly bytes: number;
      }[];
    },
  ): void {
    this.uiPlacements = placements;
    this.uiSyncMs += syncMs;
    if (details) {
      this.uiLayouts = details.layouts;
      this.uiTextMeasures = details.textMeasures;
      this.uiVectorRebuilds = details.vectorRebuilds;
      this.uiVectorGeometryBytes = details.vectorGeometryBytes;
      this.uiGroupBytes = details.groupBytes;
      this.uiGroupAllocations = details.groups;
    }
    this.hasUiSync = true;
  }

  recordUiGroup(group: (typeof this.uiGroupAllocations)[number]): void {
    this.uiGroupAllocations = [...this.uiGroupAllocations, group];
    this.uiGroupBytes = (this.uiGroupBytes ?? 0) + group.bytes;
  }

  onMaskSwitch(pipeName: string, action?: string): void {
    if (
      this.activePass?.id === "ui" &&
      pipeName === "stencilMask" &&
      (action === "pushMaskBegin" || action === "push")
    ) {
      this.uiStencilMasks++;
    }
    this.pendingReason = {
      reason: "mask_switch",
      detail: action ? `${pipeName}:${action}` : pipeName,
    };
  }

  onMeshExecute(mesh: Mesh): void {
    const vertices = meshVertexCount(mesh);
    if (
      mesh instanceof ColorMesh &&
      mesh.ownerEntity !== 0 &&
      mesh.customShaderDef &&
      !isBatchedSpriteShader(mesh.customShaderDef)
    ) {
      const floats = shaderParamSize(mesh.customShaderDef);
      this.pendingReason = undefined;
      this.recordDraw(
        "material_over_16_floats",
        `entity ${mesh.ownerEntity} (Material:${mesh.customShaderDef.name}, ${floats} floats) -> MeshNode`,
        "mesh",
        mesh.shader ?? undefined,
        mesh.blendMode,
        undefined,
        vertices,
        { ...spriteIdentity(mesh, mesh.customShaderDef.name), ineligible: "parameter_capacity" },
      );
      return;
    }

    let reason: BatchBreakReason;
    let detail: string;
    const shader = mesh.shader ?? undefined;

    if (this.pendingReason) {
      ({ reason, detail } = this.pendingReason);
      this.pendingReason = undefined;
    } else if (shader && this.lastShader !== shader) {
      reason = "shader_change";
      detail = `mesh shader ${shaderLabel(this.lastShader)} -> ${shaderLabel(shader)}`;
    } else if (this.lastDrawKind === "mesh" && this.lastBlendMode !== mesh.blendMode) {
      reason = "blend_mode";
      detail = `mesh blend ${this.lastBlendMode} -> ${mesh.blendMode}`;
    } else {
      reason = "pipeline_switch";
      detail =
        this.lastDrawKind === "mesh"
          ? `mesh ${shaderLabel(shader)} draw`
          : `pipe ${this.lastDrawKind} -> mesh`;
    }

    this.recordDraw(reason, detail, "mesh", shader, mesh.blendMode, undefined, vertices);
  }

  finish(
    backend: GpuBackend | "none",
    tier: QualityTier,
    stats: RenderStats,
    extra?: {
      readonly resources?: RenderResources;
      readonly gpuUnavailable?: GpuTimingUnavailableReason;
    },
  ): RenderFrameDiagnostic {
    if (this.activePass) this.endPass();
    for (const pass of this.passes) {
      if (pass.physicalId !== undefined && this.readers.has(pass.physicalId)) {
        Object.assign(pass, { readers: this.ledger!.readersOf(pass.physicalId) });
      }
    }
    const hasUi =
      this.hasUiSync ||
      this.uiSdfDraws > 0 ||
      this.uiTextDraws > 0 ||
      this.uiStencilMasks > 0 ||
      this.uiCanvasGroups > 0 ||
      this.uiBackdropBlurs > 0;
    return {
      backend,
      tier,
      ...(this.deviceGeneration > 0 ? { deviceGeneration: this.deviceGeneration } : {}),
      ...(extra?.gpuUnavailable !== undefined ? { gpuUnavailable: extra.gpuUnavailable } : {}),
      stats,
      planar: {
        particles: this.particles,
        trailPoints: this.trailPoints,
        culledParticles: this.culledParticles,
        materialSwitches: this.materialSwitches,
        views: this.planarViews,
      },
      passes: this.passes,
      ...(this.outputs.size && {
        outputs: Array.from(this.outputs, ([source, targetName]) => {
          const physicalId = this.physicalIdOf?.(source);
          return {
            targetName,
            targetBytes: source.pixelWidth * source.pixelHeight * bytesPerPixel(source.format),
            ...(physicalId !== undefined && {
              physicalId,
              readers: this.ledger?.readersOf(physicalId),
            }),
          };
        }),
      }),
      batchBreaks: this.batchBreaks,
      ...(hasUi && {
        ui: {
          sdfDraws: this.uiSdfDraws,
          textDraws: this.uiTextDraws,
          stencilMasks: this.uiStencilMasks,
          canvasGroups: this.uiCanvasGroups,
          backdropBlurs: this.uiBackdropBlurs,
          backdropBlurPasses: this.uiBackdropBlurPasses,
          placements: this.uiPlacements,
          syncMs: this.uiSyncMs,
          ...(this.uiLayouts !== undefined ? { layouts: this.uiLayouts } : {}),
          ...(this.uiTextMeasures !== undefined ? { textMeasures: this.uiTextMeasures } : {}),
          ...(this.uiVectorRebuilds !== undefined ? { vectorRebuilds: this.uiVectorRebuilds } : {}),
          ...(this.uiVectorGeometryBytes !== undefined
            ? { vectorGeometryBytes: this.uiVectorGeometryBytes }
            : {}),
          ...(this.uiGroupBytes !== undefined ? { groupBytes: this.uiGroupBytes } : {}),
          ...(this.uiGroupAllocations.length > 0
            ? { groupAllocations: this.uiGroupAllocations }
            : {}),
          ...(this.uiGroups.size > 0 ? { groups: [...this.uiGroups] } : {}),
        },
      }),
      ...(extra?.resources !== undefined ? { resources: extra.resources } : {}),
    };
  }

  dispose(): void {
    for (const [id, names] of this.readers) {
      for (const reader of names) this.ledger?.removeReader(id, reader);
    }
    for (let i = this.restoreHooks.length - 1; i >= 0; i--) {
      this.restoreHooks[i]!();
    }
    this.restoreHooks.length = 0;
    sessions.delete(this.renderer);
  }

  private recordDraw(
    reason: BatchBreakReason,
    detail: string,
    drawKind: DrawKind,
    shader: object | undefined,
    blendMode: string | undefined,
    batch: Batch | undefined,
    vertices: number,
    identity?: Partial<BatchBreakRecord>,
  ): void {
    const passId = this.activePass?.id ?? "frame";
    this.batchBreaks.push({
      passId,
      drawIndex: this.passDrawIndex++,
      view: this.activePass?.attribution?.view,
      ...identity,
      reason,
      detail,
    });
    if (this.activePass) {
      if (
        this.lastDrawKind !== "none" &&
        // Built-in pipes such as UI text and SDF each own an implicit shader.
        ((this.lastShader ?? this.lastDrawKind) !== (shader ?? drawKind) ||
          this.lastBlendMode !== blendMode)
      ) {
        this.materialSwitches++;
      }
      this.activePass.localDraws++;
      this.activePass.localVertices += vertices;
    }
    this.lastDrawKind = drawKind;
    this.lastShader = shader;
    this.lastBlendMode = blendMode;
    this.lastBatch = batch;
  }

  private hookRenderPipes(): void {
    const pipes = this.renderer.renderPipes as unknown as Record<
      string,
      { execute?: (instruction: unknown) => unknown } | undefined
    >;
    if (!pipes) return;

    this.wrapPipe(pipes, "mesh", (mesh) => {
      const m = mesh as Mesh;
      if (m.isRenderable) this.onMeshExecute(m);
    });
    for (const maskPipe of ["stencilMask", "alphaMask", "colorMask", "scissorMask"] as const) {
      this.wrapPipe(pipes, maskPipe, (instr) => {
        const action =
          instr && typeof instr === "object" && "action" in instr
            ? String((instr as { action: unknown }).action)
            : undefined;
        this.onMaskSwitch(maskPipe, action);
      });
    }
    this.wrapPipe(pipes, "particle", (container) => {
      const c = container as
        (Container & { readonly particleChildren?: readonly unknown[] }) | undefined;
      if (!c?.particleChildren?.length) return;
      if (this.pendingReason) {
        const { reason, detail } = this.pendingReason;
        this.pendingReason = undefined;
        this.recordDraw(reason, detail, "particle", undefined, c.groupBlendMode, undefined, 0);
      } else {
        this.recordDraw(
          "pipeline_switch",
          `pipe ${this.lastDrawKind} -> particle`,
          "particle",
          undefined,
          c.groupBlendMode,
          undefined,
          0,
        );
      }
    });
    this.wrapPipe(pipes, "customRender", (container) => {
      const c = container as { readonly isRenderable?: boolean } | undefined;
      if (!c?.isRenderable) return;
      if (this.pendingReason) {
        const { reason, detail } = this.pendingReason;
        this.pendingReason = undefined;
        this.recordDraw(reason, detail, "custom", undefined, undefined, undefined, 0);
      } else {
        this.recordDraw(
          "pipeline_switch",
          `pipe ${this.lastDrawKind} -> customRender`,
          "custom",
          undefined,
          undefined,
          undefined,
          0,
        );
      }
    });
  }

  private wrapPipe(
    pipes: Record<string, { execute?: (instruction: unknown) => unknown } | undefined>,
    name: string,
    beforeExecute: (arg: unknown) => void,
  ): void {
    const pipe = pipes[name];
    const orig = pipe?.execute;
    if (!pipe || typeof orig !== "function") return;
    const inherited = !Object.hasOwn(pipe, "execute");
    pipe.execute = (arg: unknown) => {
      beforeExecute(arg);
      return orig.call(pipe, arg);
    };
    this.restoreHooks.push(() => {
      if (inherited) delete pipe.execute;
      else pipe.execute = orig;
    });
  }
}
