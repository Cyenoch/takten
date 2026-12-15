import { CATPPUCCIN_MOCHA, hexToRgba } from "./catppuccin";

/**
 * Strict Content-Security-Policy for the sandboxed Launcher loopback page (`electrobun.md` §2 rule 2):
 * - `script-src 'self'` (no inline scripts, no eval);
 * - `style-src 'unsafe-inline'` without hash/nonce so WebKit runtime styles apply;
 * - `frame-src 'none'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`.
 */
export const LAUNCHER_CSP =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const LAUNCHER_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><defs><linearGradient id="b" x1="4" y1="4" x2="60" y2="60" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#0C1118"/><stop offset="100%" stop-color="#1D2B3B"/></linearGradient><linearGradient id="t" x1="27" y1="14" x2="51" y2="23" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#F5FEFF"/><stop offset="50%" stop-color="#9BEBF5"/><stop offset="100%" stop-color="#25BDD4"/></linearGradient><linearGradient id="s" x1="32" y1="26" x2="32" y2="50" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#7AE5F2"/><stop offset="100%" stop-color="#0F899E"/></linearGradient></defs><rect x="2" y="2" width="60" height="60" rx="15" fill="url(#b)" stroke="#7AE5F2" stroke-opacity="0.24" stroke-width="1.5"/><rect x="13.5" y="14.5" width="10.5" height="8.5" rx="2.2" fill="#22B8CF"/><rect x="27" y="14.5" width="23.5" height="8.5" rx="2.2" fill="url(#t)"/><rect x="27" y="26" width="10" height="23.5" rx="2.2" fill="url(#s)"/></svg>';

const LAUNCHER_FAVICON_HREF = `data:image/svg+xml,${encodeURIComponent(LAUNCHER_FAVICON_SVG)}`;

export const LAUNCHER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${LAUNCHER_CSP}">
<title>Takten — Project Launcher</title>
<link rel="icon" href="${LAUNCHER_FAVICON_HREF}">
<style>
  :root {
    color-scheme: dark;
    --bg-frame: ${CATPPUCCIN_MOCHA.crust};
    --bg-canvas: ${CATPPUCCIN_MOCHA.crust};
    --bg-titlebar: ${CATPPUCCIN_MOCHA.mantle};
    --bg-panel: ${CATPPUCCIN_MOCHA.base};
    --bg-surface: ${CATPPUCCIN_MOCHA.base};
    --bg-raised: ${CATPPUCCIN_MOCHA.surface0};
    --bg-field: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.065)};
    --bg-hover: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.045)};
    --bg-hover-strong: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.08)};
    --bg-selected: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.065)};
    --bg-pressed: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.12)};
    --line: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.1)};
    --line-hairline: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.06)};
    --ink-strong: ${CATPPUCCIN_MOCHA.text};
    --ink: ${CATPPUCCIN_MOCHA.text};
    --muted: ${CATPPUCCIN_MOCHA.subtext0};
    --subtle: ${CATPPUCCIN_MOCHA.overlay1};
    --accent: ${CATPPUCCIN_MOCHA.blue};
    --accent-hover: ${CATPPUCCIN_MOCHA.lavender};
    --accent-fg: ${CATPPUCCIN_MOCHA.crust};
    --accent-soft: #313953;
    --emerald: ${CATPPUCCIN_MOCHA.green};
    --emerald-tint: ${hexToRgba(CATPPUCCIN_MOCHA.green, 0.13)};
    --amber: ${CATPPUCCIN_MOCHA.yellow};
    --warn: ${CATPPUCCIN_MOCHA.yellow};
    --warn-bg: ${hexToRgba(CATPPUCCIN_MOCHA.yellow, 0.13)};
    --danger: ${CATPPUCCIN_MOCHA.red};
    --danger-solid: ${CATPPUCCIN_MOCHA.red};
    --danger-bg: ${hexToRgba(CATPPUCCIN_MOCHA.red, 0.13)};
    --shadow-raised: 0 0 0 1px ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.08)}, 0 8px 24px ${hexToRgba(CATPPUCCIN_MOCHA.crust, 0.56)};
    --scrim: ${hexToRgba(CATPPUCCIN_MOCHA.crust, 0.6)};
    --font-sans: system-ui, "PingFang SC", "Microsoft YaHei", sans-serif;
    --font-mono: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace;
    --ease-ui: cubic-bezier(0.2, 0.8, 0.2, 1);
  }

  * {
    box-sizing: border-box;
    -webkit-user-select: none;
    user-select: none;
  }

  input,
  textarea,
  [contenteditable="true"],
  .banner-error #banner-text {
    -webkit-user-select: text;
    user-select: text;
  }

  input::placeholder,
  textarea::placeholder {
    -webkit-user-select: none;
    user-select: none;
  }

  [hidden] {
    display: none !important;
  }

  ::selection {
    background: var(--accent-soft);
    color: var(--ink-strong);
  }

  ::-webkit-scrollbar {
    width: 8px;
    height: 8px;
  }
  ::-webkit-scrollbar-track {
    background: transparent;
  }
  ::-webkit-scrollbar-thumb {
    background: ${hexToRgba(CATPPUCCIN_MOCHA.subtext0, 0.24)};
    border-radius: 4px;
  }
  ::-webkit-scrollbar-thumb:hover {
    background: ${hexToRgba(CATPPUCCIN_MOCHA.subtext0, 0.4)};
  }

  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--bg-panel);
    color: var(--ink);
    font-family: var(--font-sans);
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
    -webkit-user-select: none;
    user-select: none;
    overflow: hidden;
  }

  button, input, select {
    font: inherit;
    color: inherit;
  }

  :focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .shell {
    display: grid;
    grid-template-columns: 208px minmax(0, 1fr);
    height: 100vh;
    background: var(--bg-panel);
  }

  [data-window-drag] {
    -webkit-app-region: drag;
    app-region: drag;
  }

  [data-window-no-drag],
  button,
  a,
  input,
  select,
  textarea,
  [role="button"],
  [role="tab"],
  [role="combobox"],
  [role="menuitem"],
  [contenteditable]:not([contenteditable="false"]) {
    -webkit-app-region: no-drag;
    app-region: no-drag;
  }

  html[data-window-controls="native-titlebar"] [data-window-drag] {
    -webkit-app-region: no-drag;
    app-region: no-drag;
  }

  .sidebar {
    background: var(--bg-frame);
    border-right: 1px solid var(--line-hairline);
    padding: 14px 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-height: 0;
    transition: padding-top 140ms var(--ease-ui);
  }

  html[data-window-controls="native-left"] .sidebar {
    padding-top: 44px;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 2px 10px 4px;
    font-size: 14px;
    font-weight: 600;
    letter-spacing: -0.015em;
    color: var(--ink-strong);
    transition: opacity 150ms var(--ease-ui);
  }

  .brand-mark {
    width: 17px;
    height: 17px;
    color: var(--ink-strong);
    flex-shrink: 0;
  }

  .nav-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .nav-btn {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    padding: 6px 10px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    text-align: left;
    transition: background-color 120ms var(--ease-ui), color 120ms var(--ease-ui);
  }

  .nav-btn:hover {
    background: var(--bg-hover);
    color: var(--ink);
  }

  .nav-btn[aria-current="page"] {
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.075)};
    color: var(--ink-strong);
    font-weight: 600;
  }

  .nav-btn-label {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .nav-icon {
    width: 14px;
    height: 14px;
    color: var(--subtle);
    flex-shrink: 0;
  }

  .nav-btn[aria-current="page"] .nav-icon {
    color: var(--ink-strong);
  }

  .nav-count {
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    line-height: 1;
    color: var(--subtle);
  }

  .nav-btn[aria-current="page"] .nav-count {
    color: var(--muted);
  }

  .sidebar-section {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-top: 10px;
    border-top: 1px solid var(--line-hairline);
    min-height: 0;
    overflow-y: auto;
  }

  .sidebar-section-label {
    padding: 0 10px 2px;
    font-size: 11px;
    font-weight: 600;
    color: var(--subtle);
  }

  .tag-filter-list {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .tag-nav-btn {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    padding: 5px 10px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
    font-size: 12.5px;
    cursor: pointer;
    text-align: left;
    transition: background-color 120ms var(--ease-ui), color 120ms var(--ease-ui);
  }

  .tag-nav-btn:hover {
    background: var(--bg-hover);
    color: var(--ink);
  }

  .tag-nav-btn[aria-pressed="true"] {
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.075)};
    color: var(--ink-strong);
    font-weight: 600;
  }

  .tag-nav-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    overflow: hidden;
  }

  .tag-hash {
    color: var(--subtle);
    font-weight: 500;
    flex-shrink: 0;
  }

  .tag-nav-btn[aria-pressed="true"] .tag-hash {
    color: var(--muted);
  }

  .tag-nav-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tag-nav-count {
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    color: var(--subtle);
    flex-shrink: 0;
  }

  .sidebar-footer {
    margin-top: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding-top: 10px;
    border-top: 1px solid var(--line-hairline);
  }

  .sidebar-util-btn {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 6px 10px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    text-align: left;
    font-size: 12.5px;
    transition: background-color 120ms var(--ease-ui), color 120ms var(--ease-ui);
  }

  .sidebar-util-btn:hover {
    background: var(--bg-hover);
    color: var(--ink);
  }

  .main {
    background: var(--bg-panel);
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }

  .titlebar-band {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 44px;
    height: 44px;
    background: var(--bg-panel);
    border-bottom: 1px solid var(--line-hairline);
    flex-shrink: 0;
  }

  html[data-window-controls="custom-right"] .titlebar-band {
    min-height: 38px;
    height: 38px;
  }

  .toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 20px;
    height: 100%;
    flex: 1 1 auto;
    min-width: 0;
    transition: opacity 150ms var(--ease-ui);
  }

  html[data-window-controls="custom-right"] .toolbar {
    padding-right: 10px;
  }

  .create-header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 20px;
    height: 100%;
    flex: 1 1 auto;
    min-width: 0;
    transition: opacity 150ms var(--ease-ui);
  }

  .create-header-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--ink-strong);
  }

  .titlebar-spacer {
    flex: 1 1 auto;
    height: 100%;
    min-width: 0;
  }

  .window-controls {
    display: flex;
    align-items: stretch;
    height: 38px;
    flex-shrink: 0;
    transition: opacity 150ms var(--ease-ui);
  }

  .win-ctl-btn {
    width: 46px;
    height: 38px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 120ms var(--ease-ui), color 120ms var(--ease-ui);
  }

  .win-ctl-btn:hover {
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.08)};
    color: var(--ink-strong);
  }

  .win-ctl-btn:active {
    background: var(--bg-pressed);
  }

  .win-ctl-close:hover {
    background: #c42b1c;
    color: #ffffff;
  }

  .win-ctl-close:active {
    background: #b22618;
    color: #ffffff;
  }

  html[data-window-focused="false"] .brand,
  html[data-window-focused="false"] .toolbar,
  html[data-window-focused="false"] .create-header,
  html[data-window-focused="false"] .window-controls {
    opacity: 0.68;
  }

  .search-wrap {
    position: relative;
    flex: 1 1 240px;
    min-width: 170px;
    display: flex;
    align-items: center;
  }

  .search-input {
    width: 100%;
    height: 28px;
    padding: 0 28px 0 29px;
    border: 1px solid ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.07)};
    border-radius: 5px;
    background: var(--bg-field);
    color: var(--ink);
    font-size: 12.5px;
    transition: border-color 120ms var(--ease-ui), background-color 120ms var(--ease-ui);
  }

  .search-input:hover {
    border-color: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.14)};
  }

  .search-input:focus {
    outline: none;
    border-color: var(--accent);
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.085)};
  }

  .search-input::placeholder {
    color: var(--subtle);
  }

  .search-icon {
    position: absolute;
    left: 9px;
    width: 13px;
    height: 13px;
    color: var(--subtle);
    pointer-events: none;
  }

  .search-clear {
    position: absolute;
    right: 5px;
    width: 18px;
    height: 18px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--subtle);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
  }

  .search-clear:hover {
    background: var(--bg-hover-strong);
    color: var(--ink);
  }

  .select-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  .sort-select {
    appearance: none;
    -webkit-appearance: none;
    height: 28px;
    padding: 0 26px 0 10px;
    border: 1px solid ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.08)};
    border-radius: 5px;
    background: var(--bg-field);
    color: var(--muted);
    font-size: 12px;
    cursor: pointer;
    transition: border-color 120ms var(--ease-ui), color 120ms var(--ease-ui);
  }

  .sort-select:hover {
    border-color: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.15)};
    color: var(--ink);
  }

  .select-chevron {
    position: absolute;
    right: 8px;
    width: 11px;
    height: 11px;
    color: var(--subtle);
    pointer-events: none;
  }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 28px;
    padding: 0 11px;
    border: 1px solid ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.09)};
    border-radius: 5px;
    background: var(--bg-field);
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 120ms var(--ease-ui), border-color 120ms var(--ease-ui), color 120ms var(--ease-ui);
  }

  .btn:hover:not(:disabled) {
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.1)};
    border-color: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.16)};
  }

  .btn:active:not(:disabled) {
    background: var(--bg-pressed);
  }

  .btn:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .btn-primary {
    background: var(--accent);
    border-color: transparent;
    color: var(--accent-fg);
    font-weight: 600;
  }

  .btn-primary:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: transparent;
  }

  .btn-secondary {
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.055)};
    border-color: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.09)};
    color: var(--ink);
  }

  .project-card:hover .open-btn:not(:disabled),
  .project-card[data-selected="true"] .open-btn:not(:disabled) {
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.1)};
    border-color: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.16)};
    color: var(--ink-strong);
  }

  .open-btn:disabled {
    opacity: 1;
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.075)};
    border-color: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.12)};
    color: var(--ink-strong);
  }

  .btn-danger {
    background: var(--danger-solid);
    border-color: transparent;
    color: var(--accent-fg);
    font-weight: 600;
  }

  .btn-danger:hover:not(:disabled) {
    filter: brightness(1.08);
    background: var(--danger-solid);
  }

  .btn-sm {
    height: 26px;
    padding: 0 10px;
    font-size: 12px;
  }

  .btn-ghost {
    border-color: transparent;
    background: transparent;
    color: var(--muted);
  }

  .btn-ghost:hover:not(:disabled) {
    background: var(--bg-hover-strong);
    border-color: transparent;
    color: var(--ink);
  }

  .banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 20px;
    border-bottom: 1px solid var(--line-hairline);
    font-size: 12.5px;
    flex-shrink: 0;
  }

  .banner-error {
    background: var(--danger-bg);
    color: var(--danger);
  }

  .banner-info {
    background: ${hexToRgba(CATPPUCCIN_MOCHA.blue, 0.14)};
    color: var(--ink);
  }

  .content {
    flex: 1;
    overflow-y: auto;
    min-height: 0;
    padding: 8px 20px 24px;
  }

  .project-list {
    display: flex;
    flex-direction: column;
  }

  .project-card {
    position: relative;
    display: grid;
    grid-template-columns: 32px minmax(0, 1fr) auto;
    align-items: center;
    gap: 12px;
    padding: 13px 12px;
    border: none;
    border-radius: 6px;
    background: transparent;
    transition: background-color 120ms var(--ease-ui);
    overflow: hidden;
  }

  .project-card + .project-card::before {
    content: "";
    position: absolute;
    left: 12px;
    right: 12px;
    top: 0;
    height: 1px;
    background: var(--line-hairline);
    pointer-events: none;
  }

  .project-card:hover + .project-card::before,
  .project-card[data-selected="true"] + .project-card::before,
  .project-card:hover::before,
  .project-card[data-selected="true"]::before {
    opacity: 0;
  }

  .project-card:hover {
    background: var(--bg-hover);
  }

  .project-card[data-selected="true"] {
    background: var(--bg-selected);
  }

  .project-card:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .card-progress-bar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 1px;
    background: ${hexToRgba(CATPPUCCIN_MOCHA.blue, 0.24)};
    overflow: hidden;
  }

  .card-progress-bar::after {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: -38%;
    width: 38%;
    background: linear-gradient(90deg, transparent, var(--accent), transparent);
    animation: takten-progress-slide 1.05s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }

  @keyframes takten-progress-slide {
    0% {
      transform: translateX(0);
    }
    100% {
      transform: translateX(365%);
    }
  }

  .spinner {
    width: 11px;
    height: 11px;
    border: 1.6px solid ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.24)};
    border-top-color: var(--accent);
    border-radius: 50%;
    display: inline-block;
    flex-shrink: 0;
    animation: takten-spin 0.72s linear infinite;
  }

  @keyframes takten-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .project-icon {
    width: 32px;
    height: 32px;
    border-radius: 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: ${hexToRgba(CATPPUCCIN_MOCHA.blue, 0.12)};
    color: ${CATPPUCCIN_MOCHA.blue};
    flex-shrink: 0;
  }

  .project-card[data-selected="true"] .project-icon {
    background: ${hexToRgba(CATPPUCCIN_MOCHA.teal, 0.14)};
    color: ${CATPPUCCIN_MOCHA.teal};
  }

  .row-body {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .row-title-line {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
    min-width: 0;
  }

  .project-title {
    font-size: 13.5px;
    font-weight: 600;
    color: var(--ink-strong);
    letter-spacing: -0.01em;
    word-break: break-word;
  }

  .project-raw-name {
    font-size: 12px;
    color: var(--subtle);
  }

  .trust-indicator {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 15px;
    height: 15px;
    color: var(--subtle);
    flex-shrink: 0;
  }

  .trust-indicator[data-trusted="true"] {
    color: var(--emerald);
  }

  .badge {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 6px;
    border-radius: 4px;
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.055)};
    color: var(--muted);
    font-size: 11px;
    font-weight: 500;
  }

  .badge-open {
    background: var(--emerald-tint);
    color: var(--emerald);
  }

  .badge-warn {
    background: var(--warn-bg);
    color: var(--warn);
  }

  .row-meta-line {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--subtle);
    font-size: 12px;
    min-width: 0;
  }

  .project-path {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .meta-dot {
    color: var(--subtle);
    flex-shrink: 0;
  }

  .project-time {
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
    color: var(--subtle);
  }

  .tag-label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 18px;
    padding: 0 6px;
    border-radius: 4px;
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.05)};
    color: var(--muted);
    font-size: 11px;
  }

  .tag-remove {
    border: none;
    background: transparent;
    padding: 0 1px;
    color: var(--subtle);
    cursor: pointer;
    line-height: 1;
  }

  .tag-remove:hover {
    color: var(--ink-strong);
  }

  .inline-edit-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    margin-top: 4px;
  }

  .inline-input {
    height: 24px;
    padding: 0 8px;
    border: 1px solid var(--accent);
    border-radius: 5px;
    background: var(--bg-frame);
    color: var(--ink-strong);
    font-size: 12px;
    width: 150px;
  }

  .card-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .icon-btn {
    width: 26px;
    height: 26px;
    padding: 0;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--subtle);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: background-color 120ms var(--ease-ui), color 120ms var(--ease-ui);
  }

  .icon-btn:hover {
    background: var(--bg-hover-strong);
    color: var(--ink);
  }

  .pin-btn[aria-pressed="true"] {
    color: var(--amber);
  }

  .more-btn[aria-expanded="true"] {
    background: var(--bg-hover-strong);
    color: var(--ink-strong);
  }

  .open-btn {
    min-width: 60px;
  }

  .popover-menu {
    position: fixed;
    min-width: 180px;
    padding: 4px;
    border-radius: 8px;
    background: var(--bg-raised);
    box-shadow: var(--shadow-raised);
    z-index: 60;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .menu-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 6px 10px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--ink);
    font-size: 12.5px;
    text-align: left;
    cursor: pointer;
    transition: background-color 100ms var(--ease-ui);
  }

  .menu-item:hover {
    background: var(--bg-hover-strong);
  }

  .menu-item-danger {
    color: var(--danger);
  }

  .menu-item-danger:hover {
    background: var(--danger-bg);
  }

  .menu-divider {
    height: 1px;
    margin: 4px 6px;
    background: var(--line-hairline);
  }

  .empty-state {
    padding: 64px 24px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    color: var(--muted);
    text-align: center;
  }

  .empty-icon {
    width: 34px;
    height: 34px;
    border-radius: 8px;
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.04)};
    color: var(--subtle);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .empty-title {
    font-size: 13.5px;
    font-weight: 600;
    color: var(--ink-strong);
  }

  .empty-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    justify-content: center;
  }

  .create-pane {
    max-width: 540px;
    margin-top: 12px;
    padding: 20px 22px;
    border-radius: 8px;
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.025)};
    border: 1px solid var(--line-hairline);
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .create-heading {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    letter-spacing: -0.015em;
    color: var(--ink-strong);
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .field-label {
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
  }

  .field-row {
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .text-input {
    flex: 1;
    height: 32px;
    padding: 0 10px;
    border: 1px solid ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.08)};
    border-radius: 5px;
    background: var(--bg-field);
    color: var(--ink-strong);
    transition: border-color 120ms var(--ease-ui);
  }

  .text-input:focus {
    outline: none;
    border-color: var(--accent);
  }

  .path-preview {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--subtle);
    word-break: break-all;
    min-height: 18px;
  }

  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    z-index: 70;
  }

  .modal-card {
    width: 100%;
    max-width: 420px;
    background: var(--bg-raised);
    border-radius: 8px;
    box-shadow: var(--shadow-raised);
    padding: 20px 22px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .modal-title {
    margin: 0;
    font-size: 14.5px;
    font-weight: 600;
    color: var(--ink-strong);
  }

  .modal-body {
    margin: 0;
    font-size: 12.5px;
    color: var(--muted);
    line-height: 1.55;
  }

  .modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }
</style>
</head>
<body>
  <div class="shell">
    <aside class="sidebar" aria-label="View navigation" data-window-drag>
      <div class="brand">
        <svg class="brand-mark" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect x="2" y="3" width="4.75" height="3.75" rx="1.1" fill="currentColor" opacity="0.72"></rect>
          <rect x="8.25" y="3" width="9.75" height="3.75" rx="1.1" fill="currentColor"></rect>
          <rect x="8.25" y="8.25" width="3.85" height="9.25" rx="1.1" fill="currentColor"></rect>
        </svg>
        <span>Takten</span>
      </div>

      <nav class="nav-list" data-window-no-drag>
        <button type="button" class="nav-btn" data-nav="all" aria-current="page" data-window-no-drag>
          <span class="nav-btn-label">
            <svg class="nav-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
              <rect x="2.25" y="2.25" width="4.5" height="4.5" rx="1"></rect>
              <rect x="9.25" y="2.25" width="4.5" height="4.5" rx="1"></rect>
              <rect x="2.25" y="9.25" width="4.5" height="4.5" rx="1"></rect>
              <rect x="9.25" y="9.25" width="4.5" height="4.5" rx="1"></rect>
            </svg>
            <span>All Projects</span>
          </span>
          <span class="nav-count" id="count-all">0</span>
        </button>
        <button type="button" class="nav-btn" data-nav="pinned" data-window-no-drag>
          <span class="nav-btn-label">
            <svg class="nav-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
              <path d="M8 2.1l1.82 3.69 4.08.59-2.95 2.88.7 4.06L8 11.4l-3.65 1.92.7-4.06L2.1 6.38l4.08-.59L8 2.1z"></path>
            </svg>
            <span>Pinned</span>
          </span>
          <span class="nav-count" id="count-pinned">0</span>
        </button>
      </nav>

      <div id="tag-filter-section" class="sidebar-section" data-window-no-drag hidden>
        <div class="sidebar-section-label">Tags</div>
        <div id="tag-filter-list" class="tag-filter-list"></div>
      </div>

      <div class="sidebar-footer" data-window-no-drag>
        <button type="button" id="btn-import" class="sidebar-util-btn" data-window-no-drag>
          <svg class="nav-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
            <path d="M2.25 4.25h4l1.25 1.5h6.25v6.5a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1v-8z"></path>
            <path d="M8 7.5v3.75M6.25 9.5L8 11.25 9.75 9.5"></path>
          </svg>
          <span>Import Project</span>
        </button>
        <button type="button" id="btn-scan" class="sidebar-util-btn" data-window-no-drag>
          <svg class="nav-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
            <circle cx="7" cy="7" r="4.25"></circle>
            <path d="M10.2 10.2l3.3 3.3"></path>
          </svg>
          <span>Scan Folder</span>
        </button>
      </div>
    </aside>

    <main class="main">
      <header id="titlebar-band" class="titlebar-band" data-window-drag>
        <div id="list-toolbar" class="toolbar" data-window-drag>
          <div class="search-wrap" data-window-no-drag>
            <svg class="search-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
              <circle cx="7" cy="7" r="4.5"></circle>
              <path d="M10.5 10.5L14 14"></path>
            </svg>
            <input id="search-input" class="search-input" type="search" placeholder="Search name, path, or tag" aria-label="Search projects" autocomplete="off" data-window-no-drag>
            <button type="button" id="search-clear" class="search-clear" aria-label="Clear search" title="Clear search" data-window-no-drag hidden>×</button>
          </div>
          <div class="select-wrap" data-window-no-drag>
            <select id="sort-select" class="sort-select" aria-label="Sort order" data-window-no-drag>
              <option value="recent">Recent</option>
              <option value="pinned">Pinned first</option>
              <option value="name">Name</option>
            </select>
            <svg class="select-chevron" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
              <path d="M3 4.5l3 3 3-3"></path>
            </svg>
          </div>
          <button type="button" id="btn-goto-create" class="btn btn-primary" data-window-no-drag>+ New Project</button>
        </div>
        <div id="create-toolbar" class="create-header" data-window-drag hidden>
          <button type="button" id="btn-back-list" class="btn btn-sm btn-ghost" data-window-no-drag>← Back</button>
          <span class="create-header-title">New Project</span>
          <div class="titlebar-spacer" data-window-drag></div>
        </div>
        <div id="window-controls" class="window-controls" data-window-no-drag hidden>
          <button type="button" id="btn-win-minimize" class="win-ctl-btn" aria-label="Minimize" title="Minimize" data-window-no-drag>
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1" aria-hidden="true">
              <path d="M1 5h8"></path>
            </svg>
          </button>
          <button type="button" id="btn-win-maximize" class="win-ctl-btn" aria-label="Maximize" title="Maximize" data-window-no-drag>
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1" aria-hidden="true">
              <rect x="1.5" y="1.5" width="7" height="7"></rect>
            </svg>
          </button>
          <button type="button" id="btn-win-close" class="win-ctl-btn win-ctl-close" aria-label="Close" title="Close" data-window-no-drag>
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.1" aria-hidden="true">
              <path d="M1.5 1.5l7 7M8.5 1.5l-7 7"></path>
            </svg>
          </button>
        </div>
      </header>

      <div id="banner" class="banner" role="status" hidden>
        <span id="banner-text"></span>
        <button type="button" id="banner-close" class="btn btn-sm btn-ghost">Close</button>
      </div>

      <div class="content">
        <div id="project-list" class="project-list" role="list"></div>

        <section id="create-view" class="create-pane" aria-labelledby="create-heading" hidden>
          <h1 id="create-heading" class="create-heading">New Project</h1>
          <div class="field">
            <label class="field-label" for="create-name">Project Name</label>
            <input id="create-name" class="text-input" type="text" maxlength="80" placeholder="my-game" autocomplete="off">
          </div>
          <div class="field">
            <label class="field-label" for="create-parent">Parent Folder</label>
            <div class="field-row">
              <input id="create-parent" class="text-input" type="text" readonly placeholder="No folder selected">
              <button type="button" id="btn-pick-parent" class="btn">Choose Folder...</button>
            </div>
            <div id="create-preview" class="path-preview"></div>
          </div>
          <div class="field">
            <label class="field-label" for="create-template">Template</label>
            <div class="select-wrap">
              <select id="create-template" class="sort-select"></select>
              <svg class="select-chevron" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
                <path d="M3 4.5l3 3 3-3"></path>
              </svg>
            </div>
          </div>
          <div class="field-row">
            <button type="button" id="btn-create-open" class="btn btn-primary">Create &amp; Open</button>
            <button type="button" id="btn-create-only" class="btn">Create Only</button>
            <button type="button" id="btn-create-cancel" class="btn btn-ghost">Cancel</button>
          </div>
        </section>
      </div>
    </main>
  </div>

  <div id="card-overflow-menu" class="popover-menu" role="menu" data-window-no-drag hidden></div>

  <div id="revoke-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="revoke-modal-title" hidden>
    <div class="modal-card">
      <h2 id="revoke-modal-title" class="modal-title">Revoke Project Trust?</h2>
      <p id="revoke-modal-body" class="modal-body"></p>
      <div class="modal-actions">
        <button type="button" id="revoke-cancel" class="btn">Cancel</button>
        <button type="button" id="revoke-confirm" class="btn btn-danger">Revoke &amp; Close</button>
      </div>
    </div>
  </div>
  <script src="/app.js"></script>
</body>
</html>
`;

export const LAUNCHER_SCRIPT = `"use strict";
(() => {
  const SVG_NS = "http://www.w3.org/2000/svg";

  function takeToken() {
    const slot = (globalThis.engineToken ??= {});
    if (typeof slot.value === "string" && slot.value.length > 0) {
      return Promise.resolve(slot.value);
    }
    return new Promise((resolve) => {
      slot.arrived = resolve;
    });
  }

  let tokenPromise = null;
  async function callRpc(payload) {
    if (!tokenPromise) tokenPromise = takeToken();
    const token = await tokenPromise;
    const response = await fetch("/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify(payload),
    });
    const body = await response.json();
    if (!body || body.ok !== true) {
      const errObj = body && body.error ? body.error : null;
      const msg = errObj && errObj.message ? errObj.message : "Operation failed";
      const rpcErr = new Error(msg);
      rpcErr.code = errObj && typeof errObj.code === "string" ? errObj.code : "";
      rpcErr.publishedPath =
        errObj && typeof errObj.publishedPath === "string" ? errObj.publishedPath : "";
      throw rpcErr;
    }
    return body.data;
  }

  const state = {
    tab: "all",
    query: "",
    activeTag: null,
    sort: "recent",
    projects: [],
    templates: ["blank"],
    pickedParentDir: "",
    selectedProjectDir: null,
    openingProjectPath: null,
    openMenuDir: null,
    editingTagDir: null,
    editingAliasDir: null,
    pendingRevokeDir: null,
    busy: false,
  };

  const bannerEl = document.getElementById("banner");
  const bannerTextEl = document.getElementById("banner-text");
  const bannerCloseEl = document.getElementById("banner-close");
  const revokeModalEl = document.getElementById("revoke-modal");
  const revokeModalBodyEl = document.getElementById("revoke-modal-body");
  const revokeCancelEl = document.getElementById("revoke-cancel");
  const revokeConfirmEl = document.getElementById("revoke-confirm");
  const overflowMenuEl = document.getElementById("card-overflow-menu");
  const countAllEl = document.getElementById("count-all");
  const countPinnedEl = document.getElementById("count-pinned");
  const tagFilterSectionEl = document.getElementById("tag-filter-section");
  const tagFilterListEl = document.getElementById("tag-filter-list");
  const titlebarBandEl = document.getElementById("titlebar-band");
  const toolbarEl = document.getElementById("list-toolbar");
  const createToolbarEl = document.getElementById("create-toolbar");
  const windowControlsEl = document.getElementById("window-controls");
  const winMinBtnEl = document.getElementById("btn-win-minimize");
  const winMaxBtnEl = document.getElementById("btn-win-maximize");
  const winCloseBtnEl = document.getElementById("btn-win-close");
  const projectListEl = document.getElementById("project-list");
  const createViewEl = document.getElementById("create-view");
  const searchInputEl = document.getElementById("search-input");
  const searchClearEl = document.getElementById("search-clear");
  const sortSelectEl = document.getElementById("sort-select");
  const createNameEl = document.getElementById("create-name");
  const createParentEl = document.getElementById("create-parent");
  const createPreviewEl = document.getElementById("create-preview");
  const createTemplateEl = document.getElementById("create-template");
  const navButtons = Array.from(document.querySelectorAll("[data-nav]"));

  function makeSvg(width, height, viewBox) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    svg.setAttribute("viewBox", viewBox);
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.4");
    svg.setAttribute("aria-hidden", "true");
    return svg;
  }

  function makeWindowControlSvg(kind) {
    const svg = makeSvg(10, 10, "0 0 10 10");
    svg.setAttribute("stroke-width", "1");
    if (kind === "restore") {
      const back = document.createElementNS(SVG_NS, "path");
      back.setAttribute("d", "M3 1.5h5.5v5.5");
      const front = document.createElementNS(SVG_NS, "rect");
      front.setAttribute("x", "1.5");
      front.setAttribute("y", "3");
      front.setAttribute("width", "5.5");
      front.setAttribute("height", "5.5");
      svg.append(back, front);
    } else {
      const rect = document.createElementNS(SVG_NS, "rect");
      rect.setAttribute("x", "1.5");
      rect.setAttribute("y", "1.5");
      rect.setAttribute("width", "7");
      rect.setAttribute("height", "7");
      svg.appendChild(rect);
    }
    return svg;
  }

  function syncMaximizeButton(maximized) {
    const label = maximized ? "Restore" : "Maximize";
    winMaxBtnEl.setAttribute("aria-label", label);
    winMaxBtnEl.title = label;
    winMaxBtnEl.dataset.maximized = maximized ? "true" : "false";
    winMaxBtnEl.replaceChildren(makeWindowControlSvg(maximized ? "restore" : "maximize"));
  }

  function updateTitlebarVisibility() {
    const isCreate = state.tab === "create";
    toolbarEl.hidden = isCreate;
    createToolbarEl.hidden = !isCreate;
    titlebarBandEl.hidden = false;
  }

  function applyWindowChrome(chrome) {
    const root = document.documentElement;
    if (!chrome || typeof chrome !== "object") {
      root.dataset.windowControls = "native-titlebar";
      root.dataset.windowFocused = "true";
      root.dataset.windowFullscreen = "false";
      root.dataset.windowMaximized = "false";
      root.dataset.windowPlatform = "darwin";
      windowControlsEl.hidden = true;
      syncMaximizeButton(false);
      updateTitlebarVisibility();
      return;
    }
    const controls = chrome.windowControls || "native-titlebar";
    const focused = chrome.focused !== false;
    const fullScreen = chrome.fullScreen === true;
    const maximized = chrome.maximized === true;
    const platform = chrome.platform || "darwin";
    root.dataset.windowControls = controls;
    root.dataset.windowFocused = focused ? "true" : "false";
    root.dataset.windowFullscreen = fullScreen ? "true" : "false";
    root.dataset.windowMaximized = maximized ? "true" : "false";
    root.dataset.windowPlatform = platform;
    windowControlsEl.hidden = controls !== "custom-right";
    syncMaximizeButton(maximized);
    updateTitlebarVisibility();
  }

  function showBanner(kind, message) {
    bannerEl.className = "banner " + (kind === "error" ? "banner-error" : "banner-info");
    bannerTextEl.textContent = message;
    bannerEl.hidden = false;
  }

  function clearBanner() {
    bannerEl.hidden = true;
    bannerTextEl.textContent = "";
  }

  bannerCloseEl.addEventListener("click", clearBanner);

  function syncSearchDecorations() {
    searchClearEl.hidden = searchInputEl.value.length === 0;
  }

  function closeOverflowMenu() {
    if (state.openMenuDir === null && overflowMenuEl.hidden) return;
    state.openMenuDir = null;
    overflowMenuEl.hidden = true;
    overflowMenuEl.replaceChildren();
    const expanded = projectListEl.querySelector('.more-btn[aria-expanded="true"]');
    if (expanded) expanded.setAttribute("aria-expanded", "false");
  }

  function openRevokeConfirm(project) {
    closeOverflowMenu();
    state.pendingRevokeDir = project.canonicalDir;
    revokeModalBodyEl.textContent =
      'Revoking trust for "' +
      displayTitleOf(project) +
      '" will immediately close its running editor and discard unsaved changes. You will be asked to confirm trust again next time you open it.';
    revokeModalEl.hidden = false;
    revokeCancelEl.focus();
  }

  function closeRevokeConfirm() {
    state.pendingRevokeDir = null;
    if (document.activeElement instanceof HTMLElement && revokeModalEl.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    revokeModalEl.hidden = true;
  }

  revokeCancelEl.addEventListener("click", closeRevokeConfirm);
  revokeModalEl.addEventListener("click", (e) => {
    if (e.target === revokeModalEl) closeRevokeConfirm();
  });
  revokeConfirmEl.addEventListener("click", () => {
    const dir = state.pendingRevokeDir;
    closeRevokeConfirm();
    if (!dir) return;
    runAction(async () => {
      const res = await callRpc({ _tag: "RevokeTrust", canonicalDir: dir });
      applyProjects(res.projects);
    });
  });

  function makeStarSvg(filled) {
    const svg = makeSvg(15, 15, "0 0 16 16");
    svg.setAttribute("fill", filled ? "currentColor" : "none");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute(
      "d",
      "M8 2.1l1.82 3.69 4.08.59-2.95 2.88.7 4.06L8 11.4l-3.65 1.92.7-4.06L2.1 6.38l4.08-.59L8 2.1z",
    );
    svg.appendChild(path);
    return svg;
  }

  function makeShieldSvg(trusted) {
    const svg = makeSvg(14, 14, "0 0 16 16");
    const outline = document.createElementNS(SVG_NS, "path");
    outline.setAttribute("d", "M8 1.8l5 2v4.1c0 3.1-2.1 5.4-5 6.3-2.9-.9-5-3.2-5-6.3V3.8l5-2z");
    svg.appendChild(outline);
    if (trusted) {
      const check = document.createElementNS(SVG_NS, "path");
      check.setAttribute("d", "M5.75 8.1l1.55 1.55 3.1-3.3");
      svg.appendChild(check);
    }
    return svg;
  }

  function makeDotsSvg() {
    const svg = makeSvg(15, 15, "0 0 16 16");
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("stroke", "none");
    for (const cx of [3.5, 8, 12.5]) {
      const circle = document.createElementNS(SVG_NS, "circle");
      circle.setAttribute("cx", String(cx));
      circle.setAttribute("cy", "8");
      circle.setAttribute("r", "1.25");
      svg.appendChild(circle);
    }
    return svg;
  }

  function makeProjectFolderSvg() {
    const svg = makeSvg(16, 16, "0 0 16 16");
    svg.setAttribute("stroke-width", "1.35");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute(
      "d",
      "M2.25 4.25h4l1.2 1.4h6.3v6.1a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1v-7.5z",
    );
    svg.appendChild(path);
    return svg;
  }

  function formatTime(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
    const diff = Date.now() - ms;
    if (diff < 60_000) return "Just now";
    if (diff < 3_600_000) return Math.floor(diff / 60_000) + " min ago";
    if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + " hr ago";
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + day;
  }

  function displayTitleOf(p) {
    return p.alias && p.alias.length > 0 ? p.alias : p.name;
  }

  function matchesQuery(p, q) {
    if (!q) return true;
    const needle = q.toLowerCase();
    if (displayTitleOf(p).toLowerCase().includes(needle)) return true;
    if (p.name.toLowerCase().includes(needle)) return true;
    if (p.canonicalDir.toLowerCase().includes(needle)) return true;
    if (p.displayPath.toLowerCase().includes(needle)) return true;
    return p.tags.some((tag) => tag.toLowerCase().includes(needle));
  }

  function compareProjects(a, b) {
    if (state.sort === "pinned") {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    }
    if (state.sort === "name") {
      return displayTitleOf(a).localeCompare(displayTitleOf(b), "en");
    }
    const ta = a.lastOpenedAt ?? -1;
    const tb = b.lastOpenedAt ?? -1;
    if (ta !== tb) return tb - ta;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return displayTitleOf(a).localeCompare(displayTitleOf(b), "en");
  }

  function getFilteredProjects() {
    let base = state.tab === "pinned" ? state.projects.filter((p) => p.pinned) : state.projects;
    if (state.activeTag) {
      base = base.filter((p) => p.tags.includes(state.activeTag));
    }
    const filtered = base.filter((p) => matchesQuery(p, state.query));
    filtered.sort(compareProjects);
    return { base, filtered };
  }

  function syncTagFilters() {
    const tagCounts = new Map();
    for (const p of state.projects) {
      for (const tag of p.tags) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
    }
    const tags = Array.from(tagCounts.keys()).sort((a, b) => a.localeCompare(b, "en"));
    if (state.activeTag && !tagCounts.has(state.activeTag)) {
      state.activeTag = null;
    }
    if (tags.length === 0) {
      tagFilterSectionEl.hidden = true;
      tagFilterListEl.replaceChildren();
      return;
    }
    tagFilterSectionEl.hidden = false;
    const frag = document.createDocumentFragment();
    for (const tag of tags) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tag-nav-btn";
      btn.setAttribute("aria-pressed", state.activeTag === tag ? "true" : "false");

      const labelWrap = document.createElement("span");
      labelWrap.className = "tag-nav-label";
      const hashSpan = document.createElement("span");
      hashSpan.className = "tag-hash";
      hashSpan.setAttribute("aria-hidden", "true");
      hashSpan.textContent = "#";
      const nameSpan = document.createElement("span");
      nameSpan.className = "tag-nav-name";
      nameSpan.textContent = tag;
      labelWrap.append(hashSpan, nameSpan);

      const countSpan = document.createElement("span");
      countSpan.className = "tag-nav-count";
      countSpan.textContent = String(tagCounts.get(tag));

      btn.append(labelWrap, countSpan);
      btn.addEventListener("click", () => {
        state.activeTag = state.activeTag === tag ? null : tag;
        if (state.tab === "create") setTab("all");
        else {
          syncTagFilters();
          renderList();
        }
      });
      frag.appendChild(btn);
    }
    tagFilterListEl.replaceChildren(frag);
  }

  function updateCreatePreview() {
    const name = createNameEl.value.trim();
    if (!state.pickedParentDir && !name) {
      createPreviewEl.textContent = "";
      return;
    }
    const base = state.pickedParentDir || "<Choose parent folder>";
    const sep = base.includes("\\\\") ? "\\\\" : "/";
    createPreviewEl.textContent = name ? base + sep + name : base;
  }

  const TEMPLATE_LABELS = {
    blank: "Blank 2D (blank)",
    "action-2d": "Top-Down Action 2D (action-2d)",
    "fullstack-rpc": "Fullstack RPC (fullstack-rpc)",
  };

  function syncTemplatesSelect() {
    const previous = createTemplateEl.value;
    createTemplateEl.replaceChildren();
    for (const tpl of state.templates) {
      const opt = document.createElement("option");
      opt.value = tpl;
      opt.textContent = Object.prototype.hasOwnProperty.call(TEMPLATE_LABELS, tpl)
        ? TEMPLATE_LABELS[tpl]
        : tpl;
      createTemplateEl.appendChild(opt);
    }
    if (previous && state.templates.includes(previous)) {
      createTemplateEl.value = previous;
    }
  }

  function setTab(nextTab) {
    closeOverflowMenu();
    state.tab = nextTab;
    for (const btn of navButtons) {
      if (btn.dataset.nav === nextTab) {
        btn.setAttribute("aria-current", "page");
      } else {
        btn.removeAttribute("aria-current");
      }
    }
    const isCreate = nextTab === "create";
    if (!isCreate && document.activeElement instanceof HTMLElement && createViewEl.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    updateTitlebarVisibility();
    projectListEl.hidden = isCreate;
    createViewEl.hidden = !isCreate;
    if (isCreate) {
      updateCreatePreview();
      createNameEl.focus();
    } else {
      syncTagFilters();
      renderList();
    }
  }

  function setOpeningState(projectDir) {
    if (state.openingProjectPath === projectDir) return;
    state.openingProjectPath = projectDir;
    if (state.tab !== "create") {
      renderList();
    }
  }

  function clearOpeningState(projectDir) {
    if (state.openingProjectPath === null) return;
    if (projectDir !== undefined && projectDir !== null && state.openingProjectPath !== projectDir) {
      return;
    }
    state.openingProjectPath = null;
    if (state.tab !== "create") {
      renderList();
    }
  }

  function applyOpenLifecycleEvent(detail) {
    if (!detail || typeof detail !== "object") return;
    if (detail.status === "opening" && typeof detail.path === "string") {
      setOpeningState(detail.path);
      return;
    }
    if (detail.status === "idle") {
      clearOpeningState(detail.path);
      return;
    }
    if (detail.status === "error") {
      clearOpeningState(detail.path);
      if (typeof detail.message === "string" && detail.message.length > 0) {
        showBanner("error", detail.message);
      }
    }
  }

  function runAction(work) {
    if (state.busy) return;
    state.busy = true;
    Promise.resolve()
      .then(() => work())
      .catch((err) => {
        showBanner("error", err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        state.busy = false;
      });
  }

  function openProjectWithFeedback(project) {
    const canOpen = project.health === "ok" || project.open;
    if (!canOpen) return;
    if (state.openingProjectPath === project.canonicalDir || state.busy) return;
    clearBanner();
    closeOverflowMenu();
    state.selectedProjectDir = project.canonicalDir;
    setOpeningState(project.canonicalDir);
    state.busy = true;
    callRpc({ _tag: "OpenProject", canonicalDir: project.canonicalDir })
      .then((res) => {
        clearOpeningState(project.canonicalDir);
        applyProjects(res.projects);
      })
      .catch((err) => {
        clearOpeningState(project.canonicalDir);
        showBanner("error", err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        state.busy = false;
      });
  }

  let hasAppliedProjectsOnce = false;
  function applyProjects(projects) {
    const next = Array.isArray(projects) ? projects : [];
    const unchanged =
      hasAppliedProjectsOnce &&
      state.projects.length === next.length &&
      JSON.stringify(state.projects) === JSON.stringify(next);
    state.projects = next;
    hasAppliedProjectsOnce = true;
    countAllEl.textContent = String(state.projects.length);
    countPinnedEl.textContent = String(state.projects.filter((p) => p.pinned).length);
    if (unchanged) return;
    syncTagFilters();
    if (state.tab !== "create") {
      renderList();
    }
  }

  function openCardOverflowMenu(project, anchorEl) {
    if (state.openMenuDir === project.canonicalDir && !overflowMenuEl.hidden) {
      closeOverflowMenu();
      return;
    }
    closeOverflowMenu();
    state.openMenuDir = project.canonicalDir;
    anchorEl.setAttribute("aria-expanded", "true");

    const isMac = document.documentElement.dataset.windowPlatform !== "win32" &&
      document.documentElement.dataset.windowPlatform !== "linux";
    const items = [];

    if (project.health === "ok") {
      items.push({
        label: isMac ? "Reveal in Finder" : "Show in Explorer",
        onClick: () => {
          closeOverflowMenu();
          runAction(() => callRpc({ _tag: "RevealInFolder", canonicalDir: project.canonicalDir }));
        },
      });
    }

    items.push({
      label: "Set Alias",
      onClick: () => {
        closeOverflowMenu();
        state.editingTagDir = null;
        state.editingAliasDir = project.canonicalDir;
        renderList();
      },
    });

    items.push({
      label: "Manage Tags",
      onClick: () => {
        closeOverflowMenu();
        state.editingAliasDir = null;
        state.editingTagDir = project.canonicalDir;
        renderList();
      },
    });

    items.push({ divider: true });

    if (project.trusted) {
      items.push({
        label: "Revoke Trust",
        className: "menu-item revoke-trust-btn",
        onClick: () => openRevokeConfirm(project),
      });
    }

    items.push({
      label: "Remove from List",
      className: "menu-item menu-item-danger",
      onClick: () => {
        closeOverflowMenu();
        runAction(async () => {
          const res = await callRpc({
            _tag: "RemoveFromList",
            canonicalDir: project.canonicalDir,
          });
          applyProjects(res.projects);
        });
      },
    });

    const frag = document.createDocumentFragment();
    for (const entry of items) {
      if (entry.divider) {
        const sep = document.createElement("div");
        sep.className = "menu-divider";
        sep.setAttribute("role", "separator");
        frag.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = entry.className || "menu-item";
      btn.setAttribute("role", "menuitem");
      btn.textContent = entry.label;
      btn.addEventListener("click", entry.onClick);
      frag.appendChild(btn);
    }

    overflowMenuEl.replaceChildren(frag);
    overflowMenuEl.hidden = false;

    const rect = anchorEl.getBoundingClientRect();
    const menuWidth = overflowMenuEl.offsetWidth || 184;
    const menuHeight = overflowMenuEl.offsetHeight || 160;
    const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
    const top = rect.bottom + 6 + menuHeight <= window.innerHeight - 8
      ? rect.bottom + 6
      : Math.max(8, rect.top - menuHeight - 6);
    overflowMenuEl.style.left = left + "px";
    overflowMenuEl.style.top = top + "px";
  }

  function renderEmptyState(filteredEmpty) {
    const wrap = document.createElement("div");
    wrap.className = "empty-state";

    const iconWrap = document.createElement("div");
    iconWrap.className = "empty-icon";
    const iconSvg = makeSvg(18, 18, "0 0 16 16");
    const folderPath = document.createElementNS(SVG_NS, "path");
    folderPath.setAttribute("d", "M2.25 4.25h4l1.25 1.5h6.25v6.5a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1v-8z");
    iconSvg.appendChild(folderPath);
    iconWrap.appendChild(iconSvg);

    const title = document.createElement("div");
    title.className = "empty-title";

    const actions = document.createElement("div");
    actions.className = "empty-actions";

    if (filteredEmpty && (state.query.trim().length > 0 || state.activeTag)) {
      title.textContent = "No matching projects";
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "btn btn-sm";
      clearBtn.textContent = "Clear Filters";
      clearBtn.addEventListener("click", () => {
        searchInputEl.value = "";
        state.query = "";
        state.activeTag = null;
        syncSearchDecorations();
        syncTagFilters();
        renderList();
      });
      actions.appendChild(clearBtn);
    } else if (state.tab === "pinned") {
      title.textContent = "No pinned projects";
    } else {
      // Import and Scan stay in the sidebar and the primary New Project in the toolbar; one plain way in here.
      title.textContent = "No projects yet";
      const createBtn = document.createElement("button");
      createBtn.type = "button";
      createBtn.className = "btn btn-sm";
      createBtn.textContent = "New Project";
      createBtn.addEventListener("click", () => setTab("create"));
      actions.append(createBtn);
    }

    wrap.append(iconWrap, title);
    if (actions.childNodes.length > 0) wrap.appendChild(actions);
    projectListEl.replaceChildren(wrap);
  }

  function renderProjectRow(project) {
    const card = document.createElement("div");
    card.className = "project-card";
    card.setAttribute("role", "listitem");
    card.tabIndex = 0;
    card.dataset.projectDir = project.canonicalDir;
    card.setAttribute("data-window-no-drag", "");

    const isOpening = state.openingProjectPath === project.canonicalDir;
    const isSelected = state.selectedProjectDir === project.canonicalDir;
    card.dataset.selected = isSelected ? "true" : "false";
    card.dataset.opening = isOpening ? "true" : "false";

    const canOpen = project.health === "ok" || project.open;
    const triggerOpen = () => openProjectWithFeedback(project);

    card.addEventListener("click", (e) => {
      if (e.target.closest("button, input, select")) return;
      if (state.selectedProjectDir !== project.canonicalDir) {
        state.selectedProjectDir = project.canonicalDir;
        for (const el of projectListEl.querySelectorAll(".project-card")) {
          el.dataset.selected = el.dataset.projectDir === project.canonicalDir ? "true" : "false";
        }
      }
    });
    card.addEventListener("dblclick", (e) => {
      if (e.target.closest("button, input, select")) return;
      triggerOpen();
    });
    card.addEventListener("keydown", (e) => {
      if (e.target !== card) return;
      if (e.key === "Enter") {
        e.preventDefault();
        triggerOpen();
      }
    });

    const titleText = displayTitleOf(project);
    const emblem = document.createElement("div");
    emblem.className = "project-icon";
    emblem.setAttribute("aria-hidden", "true");
    emblem.appendChild(makeProjectFolderSvg());

    const body = document.createElement("div");
    body.className = "row-body";

    const titleLine = document.createElement("div");
    titleLine.className = "row-title-line";

    if (state.editingAliasDir === project.canonicalDir) {
      const aliasInput = document.createElement("input");
      aliasInput.type = "text";
      aliasInput.className = "inline-input";
      aliasInput.maxLength = 120;
      aliasInput.value = project.alias ?? "";
      aliasInput.placeholder = project.name;
      aliasInput.setAttribute("aria-label", "Project alias");
      const commitAlias = (save) => {
        if (state.editingAliasDir !== project.canonicalDir) return;
        state.editingAliasDir = null;
        if (!save) {
          renderList();
          return;
        }
        const raw = aliasInput.value.trim();
        runAction(async () => {
          const res = await callRpc({
            _tag: "SetAlias",
            canonicalDir: project.canonicalDir,
            alias: raw.length > 0 ? raw : null,
          });
          applyProjects(res.projects);
        });
      };
      aliasInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commitAlias(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          commitAlias(false);
        }
      });
      // Ignore synthetic blur fired synchronously by Chromium while replaceChildren() detaches the previous input.
      aliasInput.addEventListener("blur", () => {
        if (!renderingList && aliasInput.isConnected) commitAlias(true);
      });
      titleLine.appendChild(aliasInput);
      queueMicrotask(() => aliasInput.focus());
    } else {
      const titleSpan = document.createElement("span");
      titleSpan.className = "project-title";
      titleSpan.textContent = titleText;
      titleLine.appendChild(titleSpan);
      if (project.alias && project.alias !== project.name) {
        const rawSpan = document.createElement("span");
        rawSpan.className = "project-raw-name";
        rawSpan.textContent = project.name;
        titleLine.appendChild(rawSpan);
      }
    }

    const trustMark = document.createElement("span");
    trustMark.className = "trust-indicator";
    trustMark.dataset.trusted = project.trusted ? "true" : "false";
    trustMark.title = project.trusted
      ? "Trusted project: opens the editor directly"
      : "Untrusted project: asks for trust on first open";
    trustMark.setAttribute("aria-label", trustMark.title);
    trustMark.appendChild(makeShieldSvg(Boolean(project.trusted)));
    titleLine.appendChild(trustMark);

    if (project.open) {
      const openBadge = document.createElement("span");
      openBadge.className = "badge badge-open";
      openBadge.textContent = "Running";
      titleLine.appendChild(openBadge);
    }

    if (project.health === "directory_missing") {
      const warn = document.createElement("span");
      warn.className = "badge badge-warn";
      warn.textContent = "Folder missing";
      titleLine.appendChild(warn);
    } else if (project.health === "config_missing") {
      const warn = document.createElement("span");
      warn.className = "badge badge-warn";
      warn.textContent = "Missing takten.json";
      titleLine.appendChild(warn);
    } else if (project.metadataStatus === "invalid") {
      const warn = document.createElement("span");
      warn.className = "badge badge-warn";
      warn.textContent = "Invalid config";
      if (project.metadataProblem) warn.title = project.metadataProblem;
      titleLine.appendChild(warn);
    }

    for (const tag of project.tags) {
      const pill = document.createElement("span");
      pill.className = "tag-label";
      pill.textContent = tag;
      titleLine.appendChild(pill);
    }

    const metaLine = document.createElement("div");
    metaLine.className = "row-meta-line";
    const pathSpan = document.createElement("span");
    pathSpan.className = "project-path";
    pathSpan.textContent = project.displayPath;
    pathSpan.title = project.canonicalDir;
    metaLine.appendChild(pathSpan);

    const timeText = formatTime(project.lastOpenedAt);
    if (timeText) {
      const dot = document.createElement("span");
      dot.className = "meta-dot";
      dot.textContent = "·";
      const timeSpan = document.createElement("span");
      timeSpan.className = "project-time";
      timeSpan.textContent = timeText;
      metaLine.append(dot, timeSpan);
    }

    body.append(titleLine, metaLine);

    if (state.editingTagDir === project.canonicalDir) {
      const tagRow = document.createElement("div");
      tagRow.className = "inline-edit-row";
      for (const tag of project.tags) {
        const pill = document.createElement("span");
        pill.className = "tag-label";
        const text = document.createElement("span");
        text.textContent = tag;
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "tag-remove";
        removeBtn.textContent = "×";
        removeBtn.title = "Remove tag " + tag;
        removeBtn.setAttribute("aria-label", removeBtn.title);
        // Keep tagInput focused on mousedown so blur does not unmount .tag-remove before click fires.
        removeBtn.addEventListener("mousedown", (e) => e.preventDefault());
        removeBtn.addEventListener("click", () =>
          runAction(async () => {
            const nextTags = project.tags.filter((t) => t !== tag);
            const res = await callRpc({
              _tag: "SetTags",
              canonicalDir: project.canonicalDir,
              tags: nextTags,
            });
            applyProjects(res.projects);
          }),
        );
        pill.append(text, removeBtn);
        tagRow.appendChild(pill);
      }

      if (project.tags.length < 20) {
        const tagInput = document.createElement("input");
        tagInput.type = "text";
        tagInput.className = "inline-input";
        tagInput.maxLength = 32;
        tagInput.placeholder = "Type tag and press Enter";
        tagInput.setAttribute("aria-label", "Add tag");
        const finishTag = (commit) => {
          if (state.editingTagDir !== project.canonicalDir) return;
          const val = tagInput.value.trim();
          state.editingTagDir = null;
          if (!commit || val.length === 0) {
            renderList();
            return;
          }
          runAction(async () => {
            const res = await callRpc({
              _tag: "SetTags",
              canonicalDir: project.canonicalDir,
              tags: [...project.tags, val],
            });
            applyProjects(res.projects);
          });
        };
        tagInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            finishTag(true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            finishTag(false);
          }
        });
        tagInput.addEventListener("blur", () => {
          if (!renderingList && tagInput.isConnected) finishTag(true);
        });
        tagRow.appendChild(tagInput);
        queueMicrotask(() => tagInput.focus());
      }
      body.appendChild(tagRow);
    }

    const actions = document.createElement("div");
    actions.className = "card-actions";
    actions.setAttribute("data-window-no-drag", "");

    const pinBtn = document.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = "icon-btn pin-btn";
    pinBtn.setAttribute("aria-pressed", project.pinned ? "true" : "false");
    pinBtn.title = project.pinned ? "Unpin" : "Pin";
    pinBtn.setAttribute("aria-label", pinBtn.title);
    pinBtn.appendChild(makeStarSvg(project.pinned));
    pinBtn.addEventListener("click", () =>
      runAction(async () => {
        const res = await callRpc({ _tag: "TogglePin", canonicalDir: project.canonicalDir });
        applyProjects(res.projects);
      }),
    );
    actions.appendChild(pinBtn);

    if (canOpen) {
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-secondary btn-sm open-btn";
      if (isOpening) {
        openBtn.disabled = true;
        const spinner = document.createElement("span");
        spinner.className = "spinner";
        spinner.setAttribute("aria-hidden", "true");
        const label = document.createElement("span");
        label.textContent = "Opening…";
        openBtn.append(spinner, label);
      } else {
        openBtn.textContent = project.open ? "Focus" : "Open";
      }
      openBtn.addEventListener("click", triggerOpen);
      actions.appendChild(openBtn);
    } else {
      const rebindBtn = document.createElement("button");
      rebindBtn.type = "button";
      rebindBtn.className = "btn btn-secondary btn-sm";
      rebindBtn.textContent = "Locate…";
      rebindBtn.addEventListener("click", () =>
        runAction(async () => {
          clearBanner();
          const res = await callRpc({
            _tag: "RebindMissingProject",
            canonicalDir: project.canonicalDir,
          });
          applyProjects(res.projects);
        }),
      );
      actions.appendChild(rebindBtn);
    }

    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "icon-btn more-btn";
    moreBtn.title = "More actions";
    moreBtn.setAttribute("aria-label", "More actions");
    moreBtn.setAttribute("aria-haspopup", "menu");
    moreBtn.setAttribute(
      "aria-expanded",
      state.openMenuDir === project.canonicalDir && !overflowMenuEl.hidden ? "true" : "false",
    );
    moreBtn.appendChild(makeDotsSvg());
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openCardOverflowMenu(project, moreBtn);
    });
    actions.appendChild(moreBtn);

    card.append(emblem, body, actions);

    if (isOpening) {
      const progressBar = document.createElement("div");
      progressBar.className = "card-progress-bar";
      progressBar.setAttribute("aria-hidden", "true");
      card.appendChild(progressBar);
    }

    return card;
  }

  let renderingList = false;
  function renderList() {
    renderingList = true;
    try {
      closeOverflowMenu();
      const { base, filtered } = getFilteredProjects();

      if (filtered.length === 0) {
        if (state.selectedProjectDir !== null) {
          state.selectedProjectDir = null;
        }
        renderEmptyState(base.length > 0);
        return;
      }

      if (!filtered.some((p) => p.canonicalDir === state.selectedProjectDir)) {
        state.selectedProjectDir = filtered[0].canonicalDir;
      }

      const fragment = document.createDocumentFragment();
      for (const project of filtered) {
        fragment.appendChild(renderProjectRow(project));
      }
      projectListEl.replaceChildren(fragment);
    } finally {
      renderingList = false;
    }
  }

  function handleScan() {
    runAction(async () => {
      clearBanner();
      const res = await callRpc({ _tag: "ScanDirectory" });
      applyProjects(res.projects);
      if (res.scannedRoot) {
        const suffix = res.truncated ? " (scan limit reached)" : "";
        showBanner(
          "info",
          "Scan complete: found " + res.discoveredCount + " project(s), added " + res.addedCount + suffix,
        );
      }
    });
  }

  function handleImport() {
    runAction(async () => {
      clearBanner();
      const res = await callRpc({ _tag: "ImportProject" });
      applyProjects(res.projects);
    });
  }

  function clearPickedParentSelection() {
    state.pickedParentDir = "";
    createParentEl.value = "";
    updateCreatePreview();
  }

  function handleCreate(openAfterCreate) {
    const name = createNameEl.value.trim();
    if (!name) {
      showBanner("error", "Please enter a project name");
      createNameEl.focus();
      return;
    }
    runAction(async () => {
      clearBanner();
      const payload = {
        _tag: "CreateProject",
        name,
        template: createTemplateEl.value || state.templates[0] || "blank",
        openAfterCreate,
      };
      const usedParentDir = state.pickedParentDir;
      if (usedParentDir) {
        payload.parentDir = usedParentDir;
      }
      let res;
      try {
        res = await callRpc(payload);
      } catch (err) {
        if (
          usedParentDir &&
          state.pickedParentDir === usedParentDir &&
          err &&
          (err.code === "UnapprovedDirectory" || err.publishedPath)
        ) {
          clearPickedParentSelection();
        }
        throw err;
      }
      if (usedParentDir && state.pickedParentDir === usedParentDir) {
        clearPickedParentSelection();
      }
      applyProjects(res.projects);
      if (res.createdDir) {
        createNameEl.value = "";
        updateCreatePreview();
        state.selectedProjectDir = res.createdDir;
        setTab("all");
      }
    });
  }

  function moveSelection(delta) {
    const { filtered } = getFilteredProjects();
    if (filtered.length === 0) return;
    const currentIdx = filtered.findIndex((p) => p.canonicalDir === state.selectedProjectDir);
    const nextIdx =
      currentIdx < 0
        ? 0
        : Math.max(0, Math.min(filtered.length - 1, currentIdx + delta));
    const nextDir = filtered[nextIdx].canonicalDir;
    state.selectedProjectDir = nextDir;
    for (const el of projectListEl.querySelectorAll(".project-card")) {
      const selected = el.dataset.projectDir === nextDir;
      el.dataset.selected = selected ? "true" : "false";
      if (selected && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest" });
      }
    }
  }

  for (const btn of navButtons) {
    btn.addEventListener("click", () => setTab(btn.dataset.nav));
  }

  searchInputEl.addEventListener("input", () => {
    state.query = searchInputEl.value.trim();
    syncSearchDecorations();
    renderList();
  });

  searchClearEl.addEventListener("click", () => {
    searchInputEl.value = "";
    state.query = "";
    syncSearchDecorations();
    renderList();
    searchInputEl.focus();
  });

  sortSelectEl.addEventListener("change", () => {
    state.sort = sortSelectEl.value;
    renderList();
  });

  document.getElementById("btn-scan").addEventListener("click", handleScan);
  document.getElementById("btn-import").addEventListener("click", handleImport);
  document.getElementById("btn-goto-create").addEventListener("click", () => setTab("create"));
  document.getElementById("btn-back-list").addEventListener("click", () => setTab("all"));
  document.getElementById("btn-create-cancel").addEventListener("click", () => setTab("all"));

  createNameEl.addEventListener("input", updateCreatePreview);
  document.getElementById("btn-pick-parent").addEventListener("click", () =>
    runAction(async () => {
      const res = await callRpc({ _tag: "PickDirectory", purpose: "create" });
      if (res.directory) {
        state.pickedParentDir = res.directory;
        createParentEl.value = res.directory;
        updateCreatePreview();
      }
    }),
  );

  document.getElementById("btn-create-open").addEventListener("click", () => handleCreate(true));
  document.getElementById("btn-create-only").addEventListener("click", () => handleCreate(false));
  winMinBtnEl.addEventListener("click", () => globalThis.__taktenWindowControl?.("minimize"));
  winMaxBtnEl.addEventListener("click", () => globalThis.__taktenWindowControl?.("toggleMaximize"));
  winCloseBtnEl.addEventListener("click", () => globalThis.__taktenWindowControl?.("close"));

  document.addEventListener("click", (e) => {
    if (!overflowMenuEl.hidden && !overflowMenuEl.contains(e.target) && !e.target.closest(".more-btn")) {
      closeOverflowMenu();
    }
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!overflowMenuEl.hidden) {
        e.preventDefault();
        closeOverflowMenu();
        return;
      }
      if (!revokeModalEl.hidden) {
        e.preventDefault();
        closeRevokeConfirm();
        return;
      }
      if (document.activeElement === searchInputEl && searchInputEl.value.length > 0) {
        e.preventDefault();
        searchInputEl.value = "";
        state.query = "";
        syncSearchDecorations();
        renderList();
        return;
      }
      return;
    }

    if (!revokeModalEl.hidden) return;
    const rawActive = document.activeElement;
    const active =
      rawActive instanceof Element && rawActive.isConnected && !rawActive.closest("[hidden]")
        ? rawActive
        : null;
    if (
      active &&
      (/^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName) || active.isContentEditable)
    ) {
      return;
    }

    const key = String(e.key || "").toLowerCase();
    if ((e.metaKey || e.ctrlKey) && !e.altKey && (key === "k" || key === "f" || (e.shiftKey && key === "p"))) {
      e.preventDefault();
      closeOverflowMenu();
      if (state.tab === "create") setTab("all");
      searchInputEl.focus();
      searchInputEl.select();
      return;
    }

    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && key === "n") {
      e.preventDefault();
      setTab("create");
      return;
    }

    if (state.tab === "create" || !overflowMenuEl.hidden) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveSelection(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveSelection(-1);
    } else if (e.key === "Enter" && state.selectedProjectDir) {
      if (active && active.closest("button")) return;
      const target = state.projects.find((p) => p.canonicalDir === state.selectedProjectDir);
      if (target) {
        e.preventDefault();
        openProjectWithFeedback(target);
      }
    }
  });

  window.addEventListener("takten:window-chrome", (e) => applyWindowChrome(e.detail));
  window.addEventListener("takten:launcher-open-state", (e) => applyOpenLifecycleEvent(e.detail));
  applyWindowChrome(globalThis.__taktenWindowChrome);
  if (globalThis.__taktenLauncherOpenState) {
    applyOpenLifecycleEvent(globalThis.__taktenLauncherOpenState);
  }

  window.addEventListener("focus", () => {
    callRpc({ _tag: "ListProjects" })
      .then((res) => {
        if (Array.isArray(res.templates) && res.templates.length > 0) {
          state.templates = res.templates;
          syncTemplatesSelect();
        }
        applyProjects(res.projects);
      })
      .catch(() => {});
  });

  runAction(async () => {
    const res = await callRpc({ _tag: "ListProjects" });
    if (Array.isArray(res.templates) && res.templates.length > 0) {
      state.templates = res.templates;
      syncTemplatesSelect();
    } else {
      syncTemplatesSelect();
    }
    applyProjects(res.projects);
  });
})();
`;
