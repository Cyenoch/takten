import * as stylex from "@stylexjs/stylex";
import { useEffect, useId, useState } from "react";

import { shared } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";

const styles = stylex.create({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    padding: space.l,
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.line,
    backgroundColor: color.field,
  },
  compact: {
    padding: space.m,
    gap: space.s,
  },
  headline: {
    fontSize: 22,
    lineHeight: 1.25,
    color: color.ink,
    overflowWrap: "anywhere",
  },
  headlineLarge: {
    fontSize: 32,
  },
  sample: {
    fontSize: 14,
    lineHeight: 1.45,
    color: color.inkSecondary,
    overflowWrap: "anywhere",
  },
  meta: {
    fontSize: size.small,
    color: color.muted,
  },
  error: {
    fontSize: size.small,
    color: color.error,
  },
});

type FontStatus = "loading" | "loaded" | "error";

/** Loads a font asset via the browser `FontFace` API and renders an interactive glyph specimen. */
export function FontSpecimenPreview({
  url,
  name,
  compact = false,
}: {
  readonly url: string;
  readonly name?: string;
  readonly compact?: boolean;
}) {
  const rawId = useId();
  const family = `takten-preview-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [status, setStatus] = useState<FontStatus>("loading");

  useEffect(() => {
    const Ctor = (globalThis as { readonly FontFace?: typeof FontFace }).FontFace;
    const fontSet = typeof document !== "undefined" ? document.fonts : undefined;
    if (typeof Ctor !== "function" || !fontSet) {
      setStatus("loaded");
      return;
    }

    let cancelled = false;
    let addedFace: FontFace | null = null;
    setStatus("loading");

    const face = new Ctor(family, `url(${JSON.stringify(url)})`);
    void face
      .load()
      .then((loaded) => {
        if (cancelled) return;
        fontSet.add(loaded);
        addedFace = loaded;
        setStatus("loaded");
      })
      .catch(() => {
        if (!cancelled) setStatus("error");
      });

    return () => {
      cancelled = true;
      if (addedFace) {
        fontSet.delete(addedFace);
      }
    };
  }, [family, url]);

  const previewStyle = status === "loaded" ? { fontFamily: `"${family}", ${font.ui}` } : undefined;

  return (
    <div
      data-font-preview=""
      data-font-status={status}
      {...stylex.props(styles.card, compact && styles.compact)}
    >
      <div
        data-font-specimen=""
        style={previewStyle}
        {...stylex.props(styles.headline, !compact && styles.headlineLarge)}
      >
        AaBbCc 123 蛋蛋
      </div>
      <div style={previewStyle} {...stylex.props(styles.sample)}>
        The quick brown fox jumps over the lazy dog · 敏捷的棕色狐狸跳过懒狗
      </div>
      <div {...stylex.props(styles.meta, shared.ellipsis)}>
        {status === "error"
          ? `Could not load font preview${name ? ` (${name})` : ""}`
          : status === "loading"
            ? `Loading font${name ? `: ${name}` : "…"}`
            : (name ?? "Font preview")}
      </div>
    </div>
  );
}
