import { Input as Base } from "@base-ui/react/input";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import {
  createContext,
  useContext,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type RefCallback,
} from "react";

import { IconButton } from "./button";
import { isComposing } from "./formValidation";
import { Icon } from "./icon";
import { shared } from "./shared";
import { color, size, space } from "./tokens.stylex";

const styles = stylex.create({
  area: { height: "auto", minHeight: size.control, paddingBlock: space.xs, resize: "none" },
  still: { display: "flex", alignItems: "center", overflow: "hidden", whiteSpace: "nowrap" },
  stillArea: { display: "block", overflowWrap: "anywhere", whiteSpace: "pre-wrap" },
  search: {
    flexGrow: 1,
    position: "relative",
    display: "flex",
    alignItems: "center",
    height: size.control,
    minWidth: 0,
    color: color.muted,
  },
  searchIcon: { position: "absolute", insetInlineStart: space.l, pointerEvents: "none" },
  searchInput: { paddingInlineStart: 28 },
  clearRoom: { paddingInlineEnd: 26 },
  clear: { position: "absolute", insetInlineEnd: 3 },
});

interface TextInputProps extends Omit<
  ComponentProps<typeof Base>,
  "className" | "style" | "value" | "onChange" | "onValueChange" | "render" | "ref"
> {
  /** Also of the text that it is while read only. */
  readonly ref?: RefCallback<HTMLElement>;
  readonly label: string;
  readonly value: string;
  readonly invalid?: boolean;
  readonly style?: StyleXStyles;
  onChange(value: string): void;
}

/** One that is read only is plain text: what cannot be typed into must not take the focus. */
export function TextInput({ label, invalid = false, style, onChange, ...props }: TextInputProps) {
  if (props.readOnly) {
    return (
      <output
        ref={props.ref}
        aria-label={label}
        {...stylex.props(
          shared.field,
          shared.readOnly,
          styles.still,
          props.value === "" && shared.muted,
          style,
        )}
      >
        {props.value || props.placeholder}
      </output>
    );
  }
  return (
    <Base
      // Nothing here is a name or a password that a browser or an extension could know.
      autoComplete="off"
      data-1p-ignore
      data-lpignore="true"
      data-bwignore
      {...props}
      aria-label={label}
      aria-invalid={invalid}
      onValueChange={onChange}
      {...stylex.props(shared.field, style)}
    />
  );
}

export function SearchInput({
  clearLabel,
  style,
  ...props
}: TextInputProps & { readonly clearLabel: string }) {
  const isEmpty = props.value === "";
  return (
    <span {...stylex.props(styles.search, style)}>
      <Icon name="search" size={14} style={styles.searchIcon} />
      <TextInput
        spellCheck={false}
        {...props}
        style={[styles.searchInput, !isEmpty && styles.clearRoom]}
      />
      {!isEmpty && (
        <IconButton
          small
          icon="close"
          label={clearLabel}
          style={styles.clear}
          onClick={() => props.onChange("")}
        />
      )}
    </span>
  );
}

/** A revision change invalidates unfinished field edits without moving keyboard focus. */
export const DraftRevision = createContext<number | undefined>(undefined);

/** Text that counts as one change: when the focus leaves it, or with Enter. Escape takes it back. */
export function useDraft(shown: string, commit: (text: string) => void) {
  const revision = useContext(DraftRevision);
  const [draft, setDraft] = useState<{ text: string; revision: number | undefined } | null>(null);
  const text = draft && draft.revision === revision ? draft.text : null;
  const discard = () => setDraft(null);
  const finish = () => {
    if (text !== null && text !== shown) commit(text);
    discard();
  };
  return {
    /** The text that was not committed yet. */
    text,
    discard,
    input: {
      value: text ?? shown,
      onChange: (text: string) => setDraft({ text, revision }),
      onBlur: finish,
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (isComposing(event)) return;
        if (event.key === "Enter") finish();
        else if (event.key === "Escape") discard();
      },
    },
  };
}

/** Enter starts a new line. */
export function TextArea({
  label,
  value,
  placeholder,
  readOnly = false,
  style,
  onCommit,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string | undefined;
  readonly readOnly?: boolean;
  readonly style?: StyleXStyles;
  onCommit(value: string): void;
}) {
  const { discard, input } = useDraft(value, onCommit);
  if (readOnly) {
    return (
      <output
        aria-label={label}
        {...stylex.props(shared.field, styles.area, shared.readOnly, styles.stillArea, style)}
      >
        {value || placeholder}
      </output>
    );
  }
  return (
    <textarea
      value={input.value}
      aria-label={label}
      placeholder={placeholder}
      rows={Math.min(6, input.value.split("\n").length)}
      onChange={(event) => input.onChange(event.target.value)}
      onBlur={input.onBlur}
      onKeyDown={(event) => event.key === "Escape" && discard()}
      {...stylex.props(shared.field, styles.area, style)}
    />
  );
}
