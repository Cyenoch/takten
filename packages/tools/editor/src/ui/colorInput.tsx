import * as stylex from "@stylexjs/stylex";

import { ColorPicker, recordRecentColor } from "./colorPicker";
import { TextInput, useDraft } from "./input";
import type { Drag } from "./numberField";
import { Popover } from "./popover";
import { shared } from "./shared";
import { color, space } from "./tokens.stylex";

const styles = stylex.create({
  box: {
    display: "flex",
    alignItems: "center",
    paddingInline: space.s,
    outlineStyle: { default: "none", ":focus-within": "solid" },
  },
  swatch: {
    flexShrink: 0,
    width: 16,
    height: 16,
    borderRadius: 4,
    boxShadow: `inset 0 0 0 1px ${color.outline}`,
    cursor: "default",
  },
  shown: (hex: string) => ({ backgroundColor: hex }),
  bare: {
    height: "100%",
    backgroundColor: "transparent",
    boxShadow: "none",
    outlineStyle: "none",
  },
  alpha: { flexShrink: 0, width: 46, textAlign: "end", color: color.muted, paddingInline: 0 },
});

/** How opaque `#rrggbbaa` is, in percent. */
const percentOf = (value: string) => Math.round(Number.parseInt(value.slice(7), 16) / 2.55);

function AlphaInput({
  label,
  value,
  readOnly,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly readOnly: boolean;
  onChange(value: string): void;
}) {
  const { input } = useDraft(`${percentOf(value)}%`, (text) => {
    const percent = Number(text.replace("%", ""));
    if (text.trim() === "" || !Number.isFinite(percent)) return;
    const byte = Math.round(Math.min(100, Math.max(0, percent)) * 2.55);
    onChange(value.slice(0, 7) + byte.toString(16).padStart(2, "0"));
  });
  return (
    <TextInput
      {...input}
      label={label}
      inputMode="decimal"
      readOnly={readOnly}
      style={[styles.bare, styles.alpha, shared.number]}
      onFocus={(event) => event.currentTarget.select()}
    />
  );
}

/** `#rrggbb`, or `#rrggbbaa` if it has an alpha. */
export function ColorInput({
  label,
  alphaLabel,
  value,
  placeholder,
  readOnly = false,
  onChange,
  onDrag,
}: {
  readonly label: string;
  /** Given if the color has an alpha. */
  readonly alphaLabel?: string;
  /** Undefined shows the placeholder, e.g. for several values at once. */
  readonly value: string | undefined;
  readonly placeholder?: string | undefined;
  readonly readOnly?: boolean;
  onChange(value: string): void;
  onDrag(): Drag<string>;
}) {
  const rgb = value?.slice(0, 7) ?? "";
  const withAlpha = (next: string) =>
    alphaLabel === undefined ? next : next + (value?.slice(7) || "ff");
  const commit = (next: string) => {
    recordRecentColor(next);
    onChange(next);
  };
  const { input } = useDraft(rgb, (text) => {
    const digits = /^#?([0-9a-f]{6})$/i.exec(text.trim())?.[1];
    if (digits !== undefined) commit(withAlpha(`#${digits.toLowerCase()}`));
  });
  return (
    <span {...stylex.props(shared.field, styles.box, readOnly && shared.readOnly)}>
      <Popover
        label={label}
        disabled={readOnly}
        trigger={
          <button
            type="button"
            aria-label={label}
            {...stylex.props(styles.swatch, shared.focus, rgb !== "" && styles.shown(rgb))}
          />
        }
      >
        {() => (
          <ColorPicker
            label={label}
            alphaLabel={alphaLabel}
            value={withAlpha(rgb || "#ffffff")}
            onChange={onChange}
            onDrag={onDrag}
          />
        )}
      </Popover>
      <TextInput
        {...input}
        label={`${label} hex`}
        readOnly={readOnly}
        placeholder={placeholder}
        style={[styles.bare, shared.number]}
        onFocus={(event) => event.currentTarget.select()}
      />
      {alphaLabel !== undefined && value !== undefined && (
        <AlphaInput label={alphaLabel} value={value} readOnly={readOnly} onChange={commit} />
      )}
    </span>
  );
}
