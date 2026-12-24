import { CATPPUCCIN_MOCHA, hexToRgba } from "./catppuccin";

const LAUNCHER_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><defs><linearGradient id="b" x1="4" y1="4" x2="60" y2="60" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#0C1118"/><stop offset="100%" stop-color="#1D2B3B"/></linearGradient><linearGradient id="t" x1="27" y1="14" x2="51" y2="23" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#F5FEFF"/><stop offset="50%" stop-color="#9BEBF5"/><stop offset="100%" stop-color="#25BDD4"/></linearGradient><linearGradient id="s" x1="32" y1="26" x2="32" y2="50" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#7AE5F2"/><stop offset="100%" stop-color="#0F899E"/></linearGradient></defs><rect x="2" y="2" width="60" height="60" rx="15" fill="url(#b)" stroke="#7AE5F2" stroke-opacity="0.24" stroke-width="1.5"/><rect x="13.5" y="14.5" width="10.5" height="8.5" rx="2.2" fill="#22B8CF"/><rect x="27" y="14.5" width="23.5" height="8.5" rx="2.2" fill="url(#t)"/><rect x="27" y="26" width="10" height="23.5" rx="2.2" fill="url(#s)"/></svg>';

export const LAUNCHER_FAVICON_HREF = `data:image/svg+xml,${encodeURIComponent(LAUNCHER_FAVICON_SVG)}`;

/** Catppuccin Mocha tokens and layout styles for the desktop Project Launcher window. */
export const LAUNCHER_STYLES = `  :root {
    color-scheme: dark;
    --bg-frame: #101a2c;
    --bg-canvas: ${CATPPUCCIN_MOCHA.crust};
    --bg-titlebar: ${CATPPUCCIN_MOCHA.mantle};
    --bg-panel: #0c101c;
    --bg-surface: ${CATPPUCCIN_MOCHA.base};
    --bg-raised: #202c42;
    --bg-field: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.065)};
    --bg-hover: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.045)};
    --bg-hover-strong: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.08)};
    --bg-selected: rgb(111 178 249 / 10%);
    --bg-pressed: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.12)};
    --line: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.1)};
    --line-hairline: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.06)};
    --ink-strong: #f2f5ff;
    --ink: #c6cee3;
    --muted: #a8b6d2;
    --subtle: #94a4c2;
    --accent: #4adace;
    --accent-hover: #81ede3;
    --accent-fg: ${CATPPUCCIN_MOCHA.crust};
    --accent-soft: #17373f;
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
    grid-template-columns: clamp(176px, 21vw, 220px) minmax(0, 1fr);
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
    background: linear-gradient(165deg, var(--bg-frame), #102139);
    padding: 14px 12px 0;
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-height: 0;
    overflow-y: auto;
    transition: padding-top 140ms var(--ease-ui);
  }

  #launcher-tiles {
    margin: auto -12px 0;
    width: calc(100% + 24px);
    height: auto;
    aspect-ratio: 39 / 45;
    flex: 0 0 auto;
    pointer-events: none;
  }

  @media (max-width: 680px), (max-height: 460px) {
    #launcher-tiles { display: none; }
  }

  html[data-window-controls="native-left"] .sidebar {
    padding-top: 44px;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 2px 10px 12px;
    font-size: 22px;
    font-weight: 600;
    letter-spacing: -0.015em;
    color: var(--ink-strong);
    transition: opacity 150ms var(--ease-ui);
  }

  .brand-mark {
    width: 28px;
    height: 28px;
    color: var(--ink-strong);
    flex-shrink: 0;
  }

  .nav-list {
    display: grid;
    position: relative;
    isolation: isolate;
    gap: 2px;
  }

  .nav-list::before {
    content: "";
    position: absolute;
    inset: 0 0 auto;
    height: calc(50% - 1px);
    border-radius: 9px;
    background: var(--accent-soft);
    z-index: -1;
    transition: transform 180ms var(--ease-ui), opacity 120ms;
  }

  .nav-list:has([data-nav="pinned"][aria-current])::before {
    transform: translateY(calc(100% + 2px));
  }

  .nav-list:not(:has([aria-current]))::before { opacity: 0; }

  .nav-btn {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    padding: 8px 10px;
    border: none;
    border-radius: 8px;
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
    color: var(--accent);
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
    color: var(--accent);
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

    min-height: 82px;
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
    border-radius: 8px;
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

  .library-tools {
    display: grid;
    gap: 2px;
  }

  .sidebar-util-btn {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 8px 10px;
    border: none;
    border-radius: 8px;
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
    position: relative;
    --gutter: clamp(16px, 3vw, 40px);
    background: radial-gradient(ellipse at 10% 0, rgb(58 156 246 / 12%), transparent 70%), var(--bg-panel);
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }

  .titlebar-band {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 80px;
    flex-shrink: 0;
  }

  .window-controls { align-self: flex-start; }
  html[data-window-controls="custom-right"] .titlebar-band { padding-top: 28px; }
  html[data-window-controls="custom-right"] .window-controls { position: absolute; right: 0; top: 0; }

  #library-heading {
    font-size: 27px;
    letter-spacing: -0.035em;
    font-weight: 650;
    margin: 0;
  }

  #library-filters {
    display: flex;
    gap: 10px;
    padding: 0 var(--gutter) 16px;
  }

  #btn-goto-create, .search-input, .sort-select {
    height: 34px;
  }

  #btn-goto-create { padding: 0 14px; }
  #btn-goto-create span { font-size: 16px; }

  .toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 var(--gutter);
    align-self: stretch;
    flex: 1 1 auto;
    min-width: 0;
    transition: opacity 150ms var(--ease-ui);
  }

  .create-header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 var(--gutter);
    align-self: stretch;
    flex: 1 1 auto;
    min-width: 0;
    transition: opacity 150ms var(--ease-ui);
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
    min-width: 0;
    display: flex;
    align-items: center;
  }

  .search-input {
    width: 100%;
    padding: 0 28px 0 29px;
    border: 1px solid ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.07)};
    border-radius: 8px;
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
    padding: 0 26px 0 10px;
    border: 1px solid ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.08)};
    border-radius: 8px;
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
    border-radius: 8px;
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
    position: absolute;
    inset: auto var(--gutter) 16px;
    z-index: 50;
    border-radius: 10px;
    box-shadow: var(--shadow-raised);
    overflow-wrap: anywhere;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 20px;

    font-size: 12.5px;
    flex-shrink: 0;
  }

  .banner-error {
    background: var(--bg-raised);
    color: var(--danger);
  }

  .banner-info {
    background: var(--bg-raised);
    color: var(--ink);
  }

  .content {
    flex: 1;
    overflow-y: auto;
    min-height: 0;
    padding: 0 var(--gutter) 24px;
  }

  .project-list {
    gap: 5px;
    display: flex;
    flex-direction: column;
  }

  .project-card {
    position: relative;
    display: grid;
    grid-template-columns: 42px minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 12px;
    padding: 16px 14px;
    border: none;
    border-radius: 12px;
    background: transparent;
    transition: background-color 120ms var(--ease-ui);
    overflow: hidden;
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
    inset: 0;
    pointer-events: none;
    border-radius: inherit;
    background: ${hexToRgba(CATPPUCCIN_MOCHA.blue, 0.08)};
    animation: opening-wash 950ms ease-in-out infinite alternate;
  }

  @keyframes opening-wash {
    from { opacity: .35; }
    to { opacity: 1; }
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
    display: grid;
    place-items: center;
    color: var(--accent);
    font-size: 15px;
    font-weight: 700;
  }
  .project-icon svg, .project-icon span { grid-area: 1 / 1; }
  .project-icon span { color: var(--bg-frame); margin-top: 6px; }
  .project-icon[data-tone="1"] { color: ${CATPPUCCIN_MOCHA.blue}; }
  .project-icon[data-tone="2"] { color: ${CATPPUCCIN_MOCHA.mauve}; }
  .project-icon[data-tone="3"] { color: ${CATPPUCCIN_MOCHA.peach}; }
  .project-icon[data-tone="missing"] { color: var(--subtle); }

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
    font-size: 15px;
    font-weight: 600;
    color: var(--ink-strong);
    letter-spacing: -0.01em;
    word-break: break-word;
  }

  .project-raw-name {
    overflow-wrap: anywhere;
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
    font-family: var(--font-sans);
    font-size: 12px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .project-time {
    font-variant-numeric: tabular-nums;
    color: var(--muted);
    font-size: 12px;
    text-align: right;
    grid-column: 3;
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
    border-radius: 8px;
    background: var(--bg-frame);
    color: var(--ink-strong);
    font-size: 12px;
    width: 150px;
  }

  .card-actions {
    grid-column: 4;
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .icon-btn {
    width: 30px;
    height: 30px;
    padding: 0;
    border: none;
    border-radius: 8px;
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

  .card-actions .btn {
    width: 78px;
    height: 30px;
    padding: 0 4px;
    gap: 4px;
  }
  .open-btn:disabled { font-size: 11px; }
  .project-card[data-selected="true"] .open-btn:not(:disabled) {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: transparent;
  }

  .popover-menu {
    transition: opacity 140ms var(--ease-ui), transform 160ms var(--ease-ui), display 160ms allow-discrete;
    max-height: calc(100vh - 16px);
    overflow: auto;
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

  .popover-menu[hidden] {
    opacity: 0;
    transform: scale(.89);
    pointer-events: none;
  }

  @starting-style {
    .popover-menu:not([hidden]) {
      opacity: 0;
      transform: scale(.89);
    }
  }

  .menu-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 8px 10px;
    border: none;
    border-radius: 8px;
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
    font-size: 15px;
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

  .create-pane > .field-row {
    margin-top: 4px;
  }

  .create-pane .btn {
    height: 34px;
    padding: 0 14px;
  }

  .text-input {
    width: 100%;
    min-width: 0;
    height: 34px;
    margin: 0;
    padding: 0 10px;
    border: 1px solid ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.08)};
    border-radius: 8px;
    background: var(--bg-field);
    color: var(--ink-strong);
    font-size: 13px;
    transition: border-color 120ms var(--ease-ui), background-color 120ms var(--ease-ui);
  }

  .field-row > .text-input {
    flex: 1 1 0%;
    width: auto;
  }

  .text-input:hover {
    border-color: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.14)};
  }

  .text-input:focus {
    outline: none;
    border-color: var(--accent);
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.085)};
  }

  .text-input::placeholder {
    color: var(--subtle);
  }

  .field .select-wrap {
    width: 100%;
    min-width: 0;
  }

  .field .select-wrap .sort-select {
    width: 100%;
    min-width: 0;
    height: 34px;
    margin: 0;
    padding: 0 30px 0 10px;
    color: var(--ink-strong);
    font-size: 13px;
  }

  .field .select-wrap .sort-select:focus {
    outline: none;
    border-color: var(--accent);
    background: ${hexToRgba(CATPPUCCIN_MOCHA.text, 0.085)};
  }

  .field .select-wrap .select-chevron {
    right: 10px;
  }

  .path-preview {
    font-family: var(--font-sans);
    font-size: 12px;
    color: var(--subtle);
    word-break: break-all;
  }

  .path-preview:empty {
    display: none;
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

  @media (max-width: 830px) {
    .project-time { display: none; }
    .project-card { grid-template-columns: 38px minmax(0, 1fr) auto; gap: 8px; padding: 12px 8px; }
    .card-actions { grid-column: 3; gap: 2px; }
  }

  @media (max-width: 680px) {
    .shell { grid-template-columns: 64px minmax(0, 1fr); }
    .sidebar { padding-inline: 8px; }
    .brand, .nav-btn, .sidebar-util-btn { justify-content: center; }
    .brand span, .nav-btn-label span, .sidebar-util-btn span, .nav-count { display: none; }
    .nav-icon { width: 18px; height: 18px; }
    .sidebar-section { margin-inline: -6px; }
    .tag-nav-btn { padding-inline: 4px; gap: 2px; }
    .tag-hash { display: none; }
    #library-heading { font-size: 19px; }
    .project-card { grid-template-columns: minmax(0, 1fr) auto; }
    .project-icon { display: none; }
    .card-actions { grid-column: 2; }

    .titlebar-band { min-height: 70px; }
    html[data-window-controls="native-left"] .toolbar { padding-left: 28px; }
  }

  @media (max-width: 510px) {
    .main { --gutter: 10px; }
    .search-input::placeholder { text-overflow: ellipsis; }
    .project-card { grid-template-columns: minmax(0, 1fr); }
    .card-actions { grid-column: 1; justify-content: flex-end; }
    .titlebar-band { min-height: 98px; padding-top: 38px; }
    html[data-window-controls="native-left"] .toolbar { padding-left: var(--gutter); }
    #btn-goto-create { padding: 0 7px; }
    #sort-select { max-width: 90px; }
    .create-pane { padding: 12px; }
    .create-pane > .field-row { flex-wrap: wrap; }
    .field .field-row { flex-direction: column; align-items: stretch; }
    .field .field-row > .text-input { flex: none; width: 100%; }
  }

  @media (pointer: coarse) {
    .icon-btn, .nav-btn, .sidebar-util-btn, .menu-item, .btn, .card-actions .btn, .search-input, .sort-select, .text-input { min-height: 42px; }
    .icon-btn { width: 42px; }
  }

  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition: none !important; animation: none !important; }
  }`;
