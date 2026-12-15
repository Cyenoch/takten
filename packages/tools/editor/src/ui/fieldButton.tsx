import { Button as Base } from "@base-ui/react/button";
import * as stylex from "@stylexjs/stylex";
import { useState, type ComponentProps } from "react";

import { Icon } from "./icon";
import { shared } from "./shared";
import { color, font, radius, size, space } from "./tokens.stylex";

const styles = stylex.create({
  /** Right to left, so that the beginning is cut off. */
  path: { direction: "rtl", textAlign: "left" },
  thumb: {
    flexShrink: 0,
    width: 18,
    height: 18,
    borderRadius: radius.sm,
    objectFit: "contain",
    imageRendering: "pixelated",
  },
  pictureThumb: {
    flexShrink: 0,
    width: 48,
    height: 48,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.lineStrong,
    objectFit: "contain",
    imageRendering: "pixelated",
  },
  pictureEmpty: {
    flexShrink: 0,
    display: "grid",
    placeItems: "center",
    width: 48,
    height: 48,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: color.lineStrong,
    backgroundColor: color.panel,
    color: color.muted,
  },
  pictureCard: {
    height: "auto",
    minHeight: 58,
    padding: space.s,
    gap: space.m,
  },
  pictureButton: {
    paddingInlineEnd: space.m,
  },
  pictureInfo: {
    flex: "1 1 0",
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: 2,
  },
  pictureName: {
    fontWeight: font.strong,
    color: color.ink,
    lineHeight: 1.3,
  },
  pictureMeta: {
    fontSize: size.small,
    color: color.muted,
    lineHeight: 1.3,
  },
  fallback: {
    display: "grid",
    placeItems: "center",
    backgroundColor: color.field,
    color: color.muted,
  },
  withThumb: { paddingInlineStart: space.s },
});

/** Inline thumbnail with an intentional muted fallback when the image is missing or fails to decode. */
function Thumb({ src, large = false }: { readonly src: string; readonly large?: boolean }) {
  const [prevSrc, setPrevSrc] = useState(src);
  const [failed, setFailed] = useState(false);
  if (prevSrc !== src) {
    setPrevSrc(src);
    setFailed(false);
  }
  if (failed) {
    return (
      <span
        data-thumb-fallback=""
        {...stylex.props(large ? styles.pictureThumb : styles.thumb, styles.fallback)}
      >
        <Icon name="sprite" size={large ? 20 : 12} />
      </span>
    );
  }
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      {...stylex.props(shared.checker, large ? styles.pictureThumb : styles.thumb)}
    />
  );
}

/** The end of a path tells files apart. */
const Shown = ({ text, isPath }: { readonly text: string; readonly isPath: boolean }) => (
  <span {...stylex.props(shared.grow, shared.ellipsis, isPath && styles.path)}>
    {isPath ? <bdi>{text}</bdi> : text}
  </span>
);

/** A value that can only be read now. It stands where it does in the field. */
export function ReadOnlyValue({
  label,
  title,
  picture,
  isPath = false,
  children,
}: {
  readonly label: string;
  /** Default what is shown. */
  readonly title?: string | undefined;
  readonly picture?: string | undefined;
  readonly isPath?: boolean;
  readonly children: string;
}) {
  return (
    <output
      aria-label={label}
      title={title ?? children}
      {...stylex.props(
        shared.field,
        shared.trigger,
        shared.readOnly,
        picture !== undefined && styles.withThumb,
      )}
    >
      {picture !== undefined && <Thumb src={picture} />}
      <Shown text={children} isPath={isPath} />
    </output>
  );
}

/** A field that opens something, as the trigger of a `Popover`. */
export function FieldButton({
  label,
  shown,
  picture,
  muted = false,
  isPath = false,
  title,
  ...props
}: Omit<ComponentProps<typeof Base>, "className" | "style" | "children"> & {
  readonly label: string;
  /** Its value, as people read it. */
  readonly shown: string;
  readonly picture?: string | undefined;
  /** It stands for no value. */
  readonly muted?: boolean;
  readonly isPath?: boolean;
}) {
  return (
    <Base
      {...props}
      aria-label={`${label}: ${shown}`}
      title={title ?? shown}
      {...stylex.props(
        shared.field,
        shared.trigger,
        picture !== undefined && styles.withThumb,
        muted && shared.muted,
      )}
    >
      {picture !== undefined && <Thumb src={picture} />}
      <Shown text={shown} isPath={isPath} />
      <Icon name="down" size={12} />
    </Base>
  );
}

function PicturePreviewBody({
  shown,
  picture,
  meta,
  muted = false,
}: {
  readonly shown: string;
  readonly picture?: string | undefined;
  readonly meta?: string | undefined;
  readonly muted?: boolean;
}) {
  return (
    <>
      {picture !== undefined ? (
        <Thumb src={picture} large />
      ) : (
        <span {...stylex.props(styles.pictureEmpty)}>
          <Icon name="sprite" size={18} />
        </span>
      )}
      <span {...stylex.props(styles.pictureInfo)}>
        <span {...stylex.props(styles.pictureName, shared.ellipsis, muted && shared.muted)}>
          {shown}
        </span>
        {meta !== undefined && meta !== "" && (
          <span {...stylex.props(styles.pictureMeta, shared.ellipsis, shared.number)}>{meta}</span>
        )}
      </span>
    </>
  );
}

/** Generous 48x48 visual asset preview card for read-only picture fields. */
export function ReadOnlyPicture({
  label,
  title,
  picture,
  meta,
  muted = false,
  children,
}: {
  readonly label: string;
  readonly title?: string | undefined;
  readonly picture?: string | undefined;
  readonly meta?: string | undefined;
  readonly muted?: boolean;
  readonly children: string;
}) {
  return (
    <output
      aria-label={label}
      title={title ?? children}
      data-picture-preview=""
      {...stylex.props(shared.field, shared.trigger, shared.readOnly, styles.pictureCard)}
    >
      <PicturePreviewBody shown={children} picture={picture} meta={meta} muted={muted} />
    </output>
  );
}

/** Generous 48x48 visual asset preview card trigger for picking images/textures. */
export function PictureFieldButton({
  label,
  shown,
  picture,
  meta,
  muted = false,
  title,
  ...props
}: Omit<ComponentProps<typeof Base>, "className" | "style" | "children"> & {
  readonly label: string;
  readonly shown: string;
  readonly picture?: string | undefined;
  readonly meta?: string | undefined;
  readonly muted?: boolean;
}) {
  return (
    <Base
      {...props}
      aria-label={`${label}: ${shown}`}
      title={title ?? shown}
      data-picture-preview=""
      {...stylex.props(shared.field, shared.trigger, styles.pictureCard, styles.pictureButton)}
    >
      <PicturePreviewBody shown={shown} picture={picture} meta={meta} muted={muted} />
      <Icon name="down" size={12} style={shared.muted} />
    </Base>
  );
}
