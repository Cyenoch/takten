import type { LabelContent } from "@takten/ui";
import { Container } from "pixi.js";

import type { NumberFont, NumberLabel } from "./numbers";
import type { PixiTextApi } from "./text";

/** Draws the labels of one node. They come and go all the time, so they do not share the instructions of the interface. */
export class UiLabels {
  readonly container = new Container({
    label: "labels",
    isRenderGroup: true,
    sortableChildren: true,
  });
  private fonts: readonly NumberFont[] = [];
  /** For each item, its label in the fonts it has had. */
  private readonly labels: (NumberLabel | undefined)[][] = [];
  private readonly texts: string[][] = [];
  private made: readonly unknown[] = [];

  constructor(private readonly text: PixiTextApi) {}

  /**
   * `scale` is logical pixels per UI unit, without what parents are scaled by for a moment, `density` device pixels, and
   * `version` that of the `Text` contract.
   */
  update(content: LabelContent, scale: number, density: number, version: number): void {
    const inputs = [content.fonts, scale, density, version];
    if (inputs.some((v, i) => v !== this.made[i])) {
      this.release();
      const fonts = content.fonts.map(({ style, ...outline }) =>
        this.text.numbers(style, outline, content.characters, scale),
      );
      this.fonts = fonts.filter((font) => font !== undefined);
      // The page of a bitmap font is still loading.
      if (this.fonts.length < fonts.length) return;
      this.made = inputs;
    }
    content.items.forEach((item, i) => {
      const labels = (this.labels[i] ??= []);
      const texts = (this.texts[i] ??= []);
      labels.forEach((label, font) => {
        if (label) label.container.visible = item.visible && font === item.font;
      });
      if (!item.visible) return;
      let label = labels[item.font];
      if (!label) {
        label = (this.fonts[item.font] as NumberFont).label();
        labels[item.font] = label;
        this.container.addChild(label.container);
      }
      if (texts[item.font] !== item.text) {
        texts[item.font] = item.text;
        label.set(item.text);
      }
      const { container } = label;
      if (label.color !== item.color) label.color = item.color;
      container.position.set(item.x, item.y);
      container.scale.set(item.scale);
      container.alpha = item.alpha;
      container.zIndex = item.order;
    });
  }

  destroy(): void {
    this.release();
    this.container.destroy();
  }

  private release(): void {
    this.made = [];
    for (const labels of this.labels.splice(0)) for (const label of labels) label?.destroy();
    this.texts.length = 0;
    for (const font of this.fonts) font.dispose();
    this.fonts = [];
  }
}
