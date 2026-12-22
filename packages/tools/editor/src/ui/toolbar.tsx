import { Button } from "@base-ui/react/button";
import { Toolbar as Base } from "@base-ui/react/toolbar";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import { createContext, use, type ReactNode } from "react";

import { shared } from "./shared";
import { color, space } from "./tokens.stylex";

const InToolbar = createContext(false);

const styles = stylex.create({
  bar: { display: "flex", alignItems: "center", gap: space.xs, minWidth: 0 },
  separator: {
    display: { default: "block", ":last-child": "none" },
    flexShrink: 0,
    width: 1,
    height: 16,
    marginInline: space.s,
    backgroundColor: color.line,
  },
});

/** Controls in a row. Tab goes to the row, the arrow keys go along it. */
export function Toolbar({
  label,
  style,
  children,
}: {
  readonly label: string;
  readonly style?: StyleXStyles;
  readonly children: ReactNode;
}) {
  return (
    <Base.Root aria-label={label} {...stylex.props(styles.bar, style)}>
      <InToolbar value={true}>{children}</InToolbar>
    </Base.Root>
  );
}

export function Separator() {
  return <span role="separator" aria-orientation="vertical" {...stylex.props(styles.separator)} />;
}

/** What a button is made of: in a toolbar, the arrow keys have to reach it. */
export const useButtonBase = () => (use(InToolbar) ? Base.Button : Button);

/** Whether the component is rendered inside a `Toolbar`. */
export const useInToolbar = (): boolean => use(InToolbar);

/** For popups: what is in them is not part of the toolbar that opened them. */
export function OutsideToolbar({ children }: { readonly children: ReactNode }) {
  return <InToolbar value={false}>{children}</InToolbar>;
}

/** Standard dock panel sub-toolbar reusing `shared.panelBar` so controls align across tabs. */
export function PanelToolbar({
  label,
  style,
  children,
}: {
  readonly label?: string;
  readonly style?: StyleXStyles;
  readonly children: ReactNode;
}) {
  return (
    <div
      role={label ? "group" : undefined}
      aria-label={label}
      {...stylex.props(shared.panelBar, style)}
    >
      {children}
    </div>
  );
}
