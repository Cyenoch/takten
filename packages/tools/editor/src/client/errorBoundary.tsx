import { logger } from "@takten/log";
import * as stylex from "@stylexjs/stylex";
import { Component, type ErrorInfo, type ReactNode } from "react";

import { Button, Icon, shared } from "../ui";
import { color, font, radius, size, space } from "../ui/tokens.stylex";

const log = logger("editor");

const styles = stylex.create({
  card: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: space.s,
    margin: space.m,
    padding: space.l,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.error,
    borderRadius: radius.panel,
    backgroundColor: color.errorSoft,
    color: color.ink,
    fontSize: size.small,
  },
  header: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    color: color.error,
    fontWeight: font.strong,
  },
  message: {
    margin: 0,
    maxWidth: "100%",
    overflowWrap: "anywhere",
    whiteSpace: "pre-wrap",
    fontFamily: font.code,
    color: color.inkSecondary,
    userSelect: "text",
  },
  compact: {
    display: "inline-flex",
    alignItems: "center",
    color: color.error,
  },
});

export interface PluginErrorBoundaryProps {
  /** Human-readable plugin, panel, or inspector label shown in diagnostics. */
  readonly label: string;
  /** Changing this key resets any caught error when the inspected target changes. */
  readonly resetKey?: string | undefined;
  /** Compact inline error badge for tight toolbar/tab header slots. */
  readonly compact?: boolean | undefined;
  readonly children: ReactNode;
}

interface PluginErrorBoundaryState {
  readonly error: Error | null;
  readonly prevResetKey: string | undefined;
}

/**
 * Isolates rendering failures inside project or built-in plugin panels, component cards, and
 * document inspectors so one broken renderer never crashes the rest of the editor workspace.
 */
export class PluginErrorBoundary extends Component<
  PluginErrorBoundaryProps,
  PluginErrorBoundaryState
> {
  override state: PluginErrorBoundaryState = {
    error: null,
    prevResetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(error: unknown): Partial<PluginErrorBoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(
    props: PluginErrorBoundaryProps,
    state: PluginErrorBoundaryState,
  ): Partial<PluginErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return { error: null, prevResetKey: props.resetKey };
    }
    return null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    log.error("Plugin UI render error in {label}: {message}", {
      label: this.props.label,
      message: error.message,
      stack: info.componentStack,
    });
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.compact) {
      return (
        <span
          role="alert"
          data-plugin-error={this.props.label}
          title={`${this.props.label} failed to render: ${error.message}`}
          {...stylex.props(styles.compact)}
        >
          <Icon name="problem" size={12} />
        </span>
      );
    }
    return (
      <div role="alert" data-plugin-error={this.props.label} {...stylex.props(styles.card)}>
        <div {...stylex.props(styles.header)}>
          <Icon name="problem" size={14} />
          <span>{`${this.props.label} failed to render`}</span>
        </div>
        <pre {...stylex.props(styles.message, shared.code)}>{error.message}</pre>
        <Button look="quiet" icon="reset" onClick={() => this.setState({ error: null })}>
          Retry
        </Button>
      </div>
    );
  }
}
