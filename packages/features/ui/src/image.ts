import type { AssetPath } from "@takten/assets";
import { bindBox, type BoxProps } from "./box";
import { createNode } from "./create";
import { icons, type IconName, type IconShape } from "./icons";
import { markLayout, markPaint, type ImageContent, type UiNode } from "./node";
import { read, watch, type Reactive } from "@takten/signals";

export interface ImageProps extends BoxProps {
  /** A texture path, or a handle from `assets.texture`. `color` multiplies it. */
  readonly src: Reactive<AssetPath<"texture"> | number>;
  /**
   * How it fills a box of another shape: `contain` (default) shows all of it, `cover` fills the box and cuts
   * the rest off, `fill` distorts, `none` keeps its size, `tile` repeats it.
   */
  readonly fit?: Reactive<ImageContent["fit"]>;
  readonly flipX?: Reactive<boolean>;
  readonly flipY?: Reactive<boolean>;
  /** UI units per texture pixel, for `none`, `tile` and slice borders. Default 1. */
  readonly imageScale?: number;
}

export interface NineSliceProps extends Omit<ImageProps, "fit" | "flipX" | "flipY"> {
  /** Border of the texture, in its pixels, that keeps its shape while the middle stretches. */
  readonly slice: number | NonNullable<ImageContent["slice"]>;
}

function imageNode(props: ImageProps, name: string): UiNode {
  const { src, fit, flipX, flipY, imageScale, ...box } = props;
  const node = createNode(name);
  const { ui } = node;
  const image: ImageContent = {
    texture: 0,
    fit: "contain",
    slice: undefined,
    imageScale: imageScale ?? 1,
    flipX: false,
    flipY: false,
    width: 0,
    height: 0,
  };
  node.image = image;
  node.measure = {
    minWidth: () => 0,
    maxWidth: () => image.width * image.imageScale,
    height: (width) => {
      const natural = image.width * image.imageScale;
      const scale = natural > 0 && image.fit !== "none" ? width / natural : 1;
      return image.height * image.imageScale * scale;
    },
  };
  watch(() => {
    const source = read(src);
    image.texture = typeof source === "number" ? source : ui.services.texture(source);
    const size =
      image.texture === 0 ? { width: 0, height: 0 } : ui.services.textureSize(image.texture);
    if (size) {
      image.width = size.width;
      image.height = size.height;
      ui.pendingImages.delete(node);
    } else {
      ui.pendingImages.add(node);
    }
    markLayout(node);
    markPaint(node);
  });
  watch(() => {
    image.fit = read(fit) ?? "contain";
    image.flipX = read(flipX) ?? false;
    image.flipY = read(flipY) ?? false;
    markLayout(node);
    markPaint(node);
  });
  bindBox(node, { color: 0xffffff, ...box });
  return node;
}

export const Image = (props: ImageProps): UiNode => imageNode(props, "Image");

/** A frame or panel drawn from one texture at any size. Put it behind content in a `Stack`. */
export function NineSlice(props: NineSliceProps): UiNode {
  const { slice, ref, ...rest } = props;
  const node = imageNode({ ...rest, fit: "fill" }, "NineSlice");
  const border =
    typeof slice === "number" ? { top: slice, right: slice, bottom: slice, left: slice } : slice;
  (node.image as ImageContent).slice = border;
  ref?.(node);
  return node;
}

export interface IconProps extends BoxProps {
  readonly name: Reactive<IconName | IconShape>;
  /** Default: as high as the text around it. */
  readonly size?: number;
}

/** A line icon in the colour of the text around it. */
export function Icon(props: IconProps): UiNode {
  const { name, size, ...box } = props;
  const node = createNode("Icon");
  const side = () => size ?? (node.inherited?.text.size ?? 16) * 1.25;
  node.measure = { minWidth: side, maxWidth: side, height: side };
  watch(() => {
    const shape = read(name);
    node.icon = typeof shape === "string" ? icons[shape] : shape;
    markPaint(node);
  });
  bindBox(node, { shrink: 0, ...box });
  return node;
}
