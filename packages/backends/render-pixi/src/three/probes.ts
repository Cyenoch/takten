import type { App } from "@takten/core";
import type { LightProbeView3D } from "@takten/graphics3d";
import { ProbeBindings, probeResidual, probeWidth } from "@takten/graphics3d/probe-bindings";
import type {
  PhysicalResourceLedger,
  QualityTier,
  SpatialLightingCapture,
  View3D,
} from "@takten/render";
import { DataTexture, FloatType, RGBAFormat, type Matrix4, type Vector3 } from "three";

export function modelResidual(out: Vector3, matrix: Matrix4) {
  const m = matrix.elements;
  return out.set(probeResidual(m[12]), probeResidual(m[13]), probeResidual(m[14]));
}

// Three's lightMapNode slot holds either authored irradiance or this view's probe.
export const probeNodes = new WeakMap<LightProbeView3D, import("three/webgpu").Node<"vec3">>();

export interface ProbeField {
  readonly selection: LightProbeView3D;
  texture: DataTexture;
  readonly table: Float32Array;
}

interface Page {
  readonly texture: DataTexture;
  bytes: number;
  allocation?: number;
}

export class ViewProbes {
  private readonly pages = new ProbeBindings<Page>(
    (data) => this.upload(data),
    (page) => {
      page.texture.dispose();
      // A warmed variant may retain the binding after the last receiver has gone.
      page.texture.onUpdate = null;
      page.texture.image.data = null;
      if (page.allocation !== undefined) this.ledger!.release(page.allocation);
    },
  );
  readonly selection = this.pages.selection;
  private field?: ProbeField;
  private current?: Page;
  private ledger?: PhysicalResourceLedger;
  capture?: SpatialLightingCapture;

  beginFrame() {
    this.capture = undefined;
    this.current = undefined;
    this.pages.beginFrame();
  }

  get textureBytes() {
    let bytes = 0;
    for (const page of this.pages.resources()) bytes += page.bytes;
    return bytes;
  }

  backfillResources() {
    for (const page of this.pages.resources()) this.track(page);
  }

  view(
    app: App,
    view: View3D,
    quality: QualityTier,
    alpha: number,
    ledger?: PhysicalResourceLedger,
    capture?: SpatialLightingCapture,
  ) {
    this.capture = capture;
    this.ledger = ledger;
    this.current = undefined;
    this.selection.collect(app, view, alpha, quality, capture);
    if (capture) {
      capture.cost.probeBytes = 0;
      capture.cost.probeUploadBytes = 0;
    }
  }

  /** Only a lit receiver with a free texture slot needs a page, including during preparation. */
  bind(): ProbeField {
    if (!this.current) {
      const page = this.pages.bind();
      this.current = page;
      if (this.capture) this.capture.cost.probeBytes = page.bytes;
      this.track(page);
      if (this.field) this.field.texture = page.texture;
      else
        this.field = { selection: this.selection, texture: page.texture, table: this.pages.table };
    }
    return this.field!;
  }

  private track(page: Page) {
    if (page.bytes && this.ledger?.tracking && !this.ledger.isLive(page.allocation)) {
      page.allocation = this.ledger.create({
        resourceClass: "texture",
        owner: "spatial.probes",
        bytes: page.bytes,
      });
    }
  }

  private upload(data: Float32Array): Page {
    const texels = Math.max(1, data.length / 4);
    const width = Math.min(probeWidth, texels);
    const height = Math.ceil(texels / width);
    const length = width * height * 4;
    let pixels = data;
    if (length !== data.length) {
      pixels = new Float32Array(length);
      pixels.set(data);
    }
    const texture = new DataTexture(pixels, width, height, RGBAFormat, FloatType);
    const page: Page = { texture, bytes: 0 };
    texture.onUpdate = () => {
      page.bytes = pixels.byteLength;
      this.track(page);
      if (this.capture && this.current === page) {
        this.capture.cost.probeBytes = page.bytes;
        this.capture.cost.probeUploadBytes = page.bytes;
      }
    };
    texture.needsUpdate = true;
    return page;
  }

  dispose() {
    probeNodes.delete(this.selection);
    this.pages.dispose();
    this.field = undefined;
    this.current = undefined;
    this.capture = undefined;
    this.ledger = undefined;
  }
}
