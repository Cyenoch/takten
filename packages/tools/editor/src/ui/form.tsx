import * as stylex from "@stylexjs/stylex";

import { color, motion, size, space } from "./tokens.stylex";

export {
  assetRenamePath,
  createAssetRenameSchema,
  createEntityRenameSchema,
  createInlineRename,
  createLayoutNameSchema,
  isComposing,
  isProjectPath,
  issueText,
  type ComposingKeyEvent,
  type InlineRenameController,
  type InlineRenameKeyEvent,
} from "./formValidation";

const styles = stylex.create({
  frame: {
    display: "grid",
    gridTemplateRows: "0fr",
    opacity: 0,
    transitionProperty: "grid-template-rows, opacity",
    transitionDuration: motion.fast,
    transitionTimingFunction: motion.ease,
  },
  shown: { gridTemplateRows: "1fr", opacity: 1 },
  inner: { overflow: "hidden" },
  message: {
    paddingTop: space.xs,
    color: color.error,
    fontSize: size.small,
    lineHeight: 1.3,
  },
});

/** Inline validation message under a form field, animating cleanly in and out. */
export function FormError({ message }: { readonly message: string | null }) {
  return (
    <div {...stylex.props(styles.frame, message !== null && styles.shown)}>
      <div {...stylex.props(styles.inner)}>
        {message !== null && (
          <p role="alert" {...stylex.props(styles.message)}>
            {message}
          </p>
        )}
      </div>
    </div>
  );
}
