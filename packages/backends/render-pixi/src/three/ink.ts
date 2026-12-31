import type { ComponentSnapshot } from "@takten/ecs";
import type { Ink3D } from "@takten/graphics3d";
import { Color, Matrix4, Vector3, Vector4, type RenderTarget } from "three";

export type InkSettings = ComponentSnapshot<typeof Ink3D.schema>;
export interface InkInput {
  readonly settings: InkSettings;
  readonly surface: RenderTarget;
  readonly inverse: Matrix4;
}

export class InkUniforms {
  readonly color = new Vector4();
  readonly thresholds = new Vector3();
  readonly inverse = new Matrix4();
  private readonly tint = new Color();

  update({ settings, inverse }: InkInput) {
    const { r, g, b } = this.tint.setHex(settings.color);
    this.color.set(r, g, b, settings.opacity);
    this.thresholds.set(settings.depthThreshold, settings.normalThreshold, settings.grazingBoost);
    this.inverse.copy(inverse);
  }
}
