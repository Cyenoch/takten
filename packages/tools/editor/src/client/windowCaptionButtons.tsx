import * as stylex from "@stylexjs/stylex";
import type { CSSProperties } from "react";

import { shared } from "../ui";
import { color, motion } from "../ui/tokens.stylex";
import { triggerWindowControl, useWindowChrome } from "./windowChrome";

const NO_DRAG_STYLE = { WebkitAppRegion: "no-drag" } as CSSProperties;

const styles = stylex.create({
  group: {
    display: "inline-flex",
    alignItems: "stretch",
    height: "100%",
    flexShrink: 0,
  },
  unfocused: {
    opacity: 0.62,
  },
  button: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 46,
    height: "100%",
    padding: 0,
    margin: 0,
    borderWidth: 0,
    borderRadius: 0,
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
      ":active": color.pressed,
    },
    color: {
      default: color.ink,
      ":hover": color.ink,
    },
    cursor: "default",
    userSelect: "none",
    transitionProperty: "background-color, color, opacity",
    transitionDuration: motion.fast,
  },
  closeButton: {
    backgroundColor: {
      default: "transparent",
      ":hover": "#c42b1c",
      ":active": "#b32417",
    },
    color: {
      default: color.ink,
      ":hover": "#ffffff",
      ":active": "#ffffff",
    },
  },
});

/** Windows `hiddenInset` non-fullscreen Fluent caption buttons (Minimize / Maximize-Restore / Close). */
export function WindowCaptionButtons() {
  const chrome = useWindowChrome();
  if (!chrome.desktop || chrome.windowControls !== "custom-right") return null;

  const maximizeLabel = chrome.maximized ? "Restore" : "Maximize";

  return (
    <div
      role="group"
      aria-label="Window controls"
      data-window-no-drag=""
      {...stylex.props(styles.group, !chrome.focused && styles.unfocused)}
      style={NO_DRAG_STYLE}
    >
      <button
        type="button"
        aria-label="Minimize"
        title="Minimize"
        data-window-no-drag=""
        onClick={() => triggerWindowControl("minimize")}
        {...stylex.props(styles.button, shared.focus)}
        style={NO_DRAG_STYLE}
      >
        <svg
          width={10}
          height={10}
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          strokeWidth={1}
          aria-hidden
        >
          <line x1="1" y1="5" x2="9" y2="5" />
        </svg>
      </button>
      <button
        type="button"
        aria-label={maximizeLabel}
        title={maximizeLabel}
        data-window-no-drag=""
        onClick={() => triggerWindowControl("toggleMaximize")}
        {...stylex.props(styles.button, shared.focus)}
        style={NO_DRAG_STYLE}
      >
        <svg
          width={10}
          height={10}
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          strokeWidth={1}
          aria-hidden
        >
          {chrome.maximized ? (
            <path d="M1.5 3.5h5v5h-5zM3.5 3.5v-2h5v5h-2" />
          ) : (
            <rect x="1.5" y="1.5" width="7" height="7" />
          )}
        </svg>
      </button>
      <button
        type="button"
        aria-label="Close"
        title="Close"
        data-window-no-drag=""
        onClick={() => triggerWindowControl("close")}
        {...stylex.props(styles.button, styles.closeButton, shared.focus)}
        style={NO_DRAG_STYLE}
      >
        <svg
          width={10}
          height={10}
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          strokeWidth={1}
          aria-hidden
        >
          <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" />
        </svg>
      </button>
    </div>
  );
}
