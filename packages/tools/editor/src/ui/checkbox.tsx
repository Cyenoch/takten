import { Checkbox as Base } from "@base-ui/react/checkbox";
import * as stylex from "@stylexjs/stylex";

import { Icon } from "./icon";
import { shared } from "./shared";
import { color, motion, size, space } from "./tokens.stylex";

const styles = stylex.create({
  box: {
    flexShrink: 0,
    display: "grid",
    placeItems: "center",
    width: 16,
    height: 16,
    borderRadius: 4,
    backgroundColor: {
      default: color.field,
      ":hover": color.pressed,
      "[data-checked]": color.accent,
      "[data-indeterminate]": color.accent,
    },
    color: color.onAccent,
    boxShadow: {
      default: `inset 0 0 0 1px ${color.muted}`,
      "[data-checked]": "none",
      "[data-indeterminate]": "none",
    },
    opacity: { default: 1, "[data-disabled]": 0.4 },
    transitionProperty: "background-color",
    transitionDuration: motion.fast,
  },
  mark: { display: "grid" },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.l,
    minHeight: size.row,
    userSelect: "none",
  },
});

interface CheckboxProps {
  readonly label: string;
  /** Undefined if only some of several things are on. */
  readonly checked: boolean | undefined;
  readonly disabled?: boolean;
  onChange(checked: boolean): void;
}

export function Checkbox({ label, checked, disabled = false, onChange }: CheckboxProps) {
  return (
    <Base.Root
      aria-label={label}
      checked={checked ?? false}
      indeterminate={checked === undefined}
      disabled={disabled}
      onCheckedChange={(next) => onChange(next)}
      {...stylex.props(styles.box, shared.focus)}
    >
      <Base.Indicator {...stylex.props(styles.mark)}>
        <Icon name={checked === undefined ? "minus" : "check"} size={12} />
      </Base.Indicator>
    </Base.Root>
  );
}

/** With its label next to it, which can be pressed too. `name` is for when that says too little on its own. */
export function CheckboxRow({ name, ...props }: CheckboxProps & { readonly name?: string }) {
  return (
    <label {...stylex.props(styles.row)}>
      <Checkbox {...props} label={name ?? props.label} />
      {props.label}
    </label>
  );
}
