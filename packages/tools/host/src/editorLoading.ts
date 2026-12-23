// Keep the opening mark and favicon identical without loading an image during navigation.
const GRADIENTS =
  '<linearGradient id="t" x1="27" y1="14" x2="51" y2="23" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#F5FEFF"/><stop offset="50%" stop-color="#9BEBF5"/><stop offset="100%" stop-color="#25BDD4"/></linearGradient><linearGradient id="s" x1="32" y1="26" x2="32" y2="50" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#7AE5F2"/><stop offset="100%" stop-color="#0F899E"/></linearGradient>';
const MARK =
  '<rect x="13.5" y="14.5" width="10.5" height="8.5" rx="2.2" fill="#22B8CF"/><rect x="27" y="14.5" width="23.5" height="8.5" rx="2.2" fill="url(#t)"/><rect x="27" y="26" width="10" height="23.5" rx="2.2" fill="url(#s)"/>';
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><defs><linearGradient id="b" x1="4" y1="4" x2="60" y2="60" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#0C1118"/><stop offset="100%" stop-color="#1D2B3B"/></linearGradient>${GRADIENTS}</defs><rect x="2" y="2" width="60" height="60" rx="15" fill="url(#b)" stroke="#7AE5F2" stroke-opacity="0.24" stroke-width="1.5"/>${MARK}</svg>`;
export const EDITOR_FAVICON_HREF = `data:image/svg+xml,${encodeURIComponent(FAVICON)}`;

/** Inline critical styles so the loading surface can paint ahead of the editor stylesheet. */
export const EDITOR_LOADING_STYLES = `
  :root { color-scheme: light dark; }
  body { margin: 0; }
  #editor-loading {
    z-index: 2147483647;
    --paper: #0c101c;
    --ink: #f2f5ff;
    --project: #c6cee3;
    --muted: #99a6c3;
    position: fixed;
    inset: 0;
    display: grid;
    place-items: center;
    overflow: auto;
    background:
      radial-gradient(ellipse 440px 340px at 44% 41%, rgb(63 126 230 / 10%), transparent),
      radial-gradient(ellipse 400px 320px at 57% 48%, rgb(127 89 217 / 8%), transparent),
      var(--paper);
    color: var(--ink);
    font: 13px/1.5 system-ui, "PingFang SC", "Microsoft YaHei", sans-serif;
    -webkit-font-smoothing: antialiased;
    -webkit-user-select: none;
    user-select: none;
  }
  @media (prefers-color-scheme: light) {
    #editor-loading {
      --paper: #f7f9fe;
      --ink: #182139;
      --project: #364361;
      --muted: #53617e;
    }
    #loading-mark { filter: brightness(.74) saturate(1.3); }
  }
  #loading-titlebar {
    position: absolute;
    inset: 0 0 auto;
    display: flex;
    justify-content: flex-end;
    height: 36px;
  }
  #loading-window-controls:not([hidden]) { display: flex; }
  #loading-window-controls button {
    display: grid;
    place-items: center;
    width: 46px;
    margin: 0;
    padding: 0;
    border: 0;
    color: inherit;
    background: transparent;
  }
  #loading-window-controls button:hover { background: rgb(136 149 180 / 14%); }
  #loading-window-controls button:active { background: rgb(136 149 180 / 24%); }
  #loading-window-controls button:last-child:hover { background: #c42b1c; color: white; }
  #loading-window-controls button:last-child:active { background: #b32417; }
  #loading-window-controls [aria-label="Maximize"] path:last-child,
  #loading-window-controls [aria-label="Restore"] path:first-child { display: none; }
  #loading-identity {
    width: min(420px, 86vw);
    padding: 40px 0;
    text-align: center;
  }
  #loading-mark {
    display: block;
    width: 54px;
    height: 54px;
    margin: auto;
  }
  #loading-identity h1 {
    margin: 12px 0 28px;
    font: 650 29px/1.2 system-ui, sans-serif;
    letter-spacing: -.045em;
  }
  #loading-project {
    margin: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    color: var(--project);
    font-size: 15px;
    font-weight: 550;
  }
  #loading-status { margin: 5px 0 0; color: var(--muted); }
  #loading-status[role="alert"] {
    max-height: 35vh;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    -webkit-user-select: text;
    user-select: text;
  }
  #loading-reload {
    margin-top: 14px;
    padding: 6px 12px;
    border: 0;
    border-radius: 6px;
    background: rgb(136 149 180 / 16%);
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  #loading-reload:hover { background: rgb(136 149 180 / 26%); }
  @media (prefers-reduced-motion: no-preference) {
    #loading-mark rect { animation: takten-beat 2.4s ease-in-out infinite; }
    #editor-loading[data-failed] #loading-mark rect { animation: none; }
    #loading-mark rect:nth-of-type(2) { animation-delay: .16s; }
    #loading-mark rect:nth-of-type(3) { animation-delay: .32s; }
  }
  @keyframes takten-beat { 0%, 55%, 100% { opacity: 1; } 25% { opacity: .62; } }
`;

export function editorLoading(project: string, status: string): string {
  return `<div id="editor-loading" data-window-drag="">
  <header id="loading-titlebar">
    <div id="loading-window-controls" role="group" aria-label="Window controls" data-window-no-drag="" hidden>
      <button type="button" aria-label="Minimize" title="Minimize" data-action="minimize">
        <svg width="10" height="10" stroke="currentColor" aria-hidden="true"><path d="M1 5.5h8"/></svg>
      </button>
      <button type="button" aria-label="Maximize" title="Maximize" data-action="toggleMaximize">
        <svg width="10" height="10" fill="none" stroke="currentColor" aria-hidden="true"><path d="M1.5 1.5h7v7h-7z"/><path d="M1.5 3.5h5v5h-5zM3.5 3.5v-2h5v5h-2"/></svg>
      </button>
      <button type="button" aria-label="Close" title="Close" data-action="close">
        <svg width="10" height="10" stroke="currentColor" aria-hidden="true"><path d="m1.5 1.5 7 7m0-7-7 7"/></svg>
      </button>
    </div>
  </header>
  <div id="loading-identity">
    <svg id="loading-mark" viewBox="12 12 40 40" aria-hidden="true"><defs>${GRADIENTS}</defs>${MARK}</svg>
    <h1>Takten</h1>
    <p id="loading-project" dir="auto">${Bun.escapeHTML(project)}</p>
    <p id="loading-status" role="status">${Bun.escapeHTML(status)}</p>
    <button id="loading-reload" type="button" hidden>Reload editor</button>
  </div>
</div>`;
}

export const EDITOR_READY_SCRIPT = `if (typeof globalThis.__electrobunSendToHost === "function") {
    globalThis.__electrobunSendToHost({ _tag: "WorkspaceReady" });
  }`;

/** Both loopback origins serve this script locally under their own script-src 'self'. */
export const EDITOR_LOADING_SCRIPT = `(() => {
  const loading = document.getElementById("editor-loading");
  const titlebar = document.getElementById("loading-titlebar");
  const controls = document.getElementById("loading-window-controls");
  const maximize = controls.querySelector('[data-action="toggleMaximize"]');
  const applyChrome = (event) => {
    const chrome = event?.detail ?? globalThis.__taktenWindowChrome;
    if (!chrome) return;
    const inset = chrome.fullScreen ? 0 : chrome.trafficLightInsetLeft;
    titlebar.style.paddingLeft = Number.isFinite(inset) && inset > 0 ? inset + "px" : "0px";
    controls.hidden = chrome.windowControls !== "custom-right";
    controls.style.opacity = chrome.focused === false ? "0.62" : "1";
    maximize.title = chrome.maximized ? "Restore" : "Maximize";
    maximize.setAttribute("aria-label", maximize.title);
  };
  for (const button of controls.querySelectorAll("button")) {
    button.addEventListener("click", () => globalThis.__taktenWindowControl?.(button.dataset.action));
  }
  applyChrome();
  globalThis.addEventListener("takten:window-chrome", applyChrome);
  const root = document.getElementById("editor");
  if (!root) return;
  const ready = () => {
    observer.disconnect();
    globalThis.removeEventListener("error", failed, true);
    globalThis.removeEventListener("unhandledrejection", failed);
    ${EDITOR_READY_SCRIPT}
  };
  const status = document.getElementById("loading-status");
  const reload = document.getElementById("loading-reload");
  reload.addEventListener("click", () => location.reload());
  const failed = (event) => {
    if (event.target !== globalThis && event.target?.type !== "module") return;
    const error = event.error ?? event.reason;
    const message = String(error ?? event.message ?? "The editor could not load.");
    const stack = error?.stack;
    loading.dataset.failed = "";
    status.setAttribute("data-window-no-drag", "");
    status.setAttribute("role", "alert");
    status.textContent = stack && !stack.includes(message) ? message + "\\n" + stack : stack || message;
    reload.hidden = false;
    ready();
  };
  globalThis.addEventListener("error", failed, true);
  globalThis.addEventListener("unhandledrejection", failed);
  const observer = new MutationObserver(() => {
    if (!root.firstElementChild || root.querySelector("[data-viewport-loading]")) return;
    loading.remove();
    globalThis.removeEventListener("takten:window-chrome", applyChrome);
    ready();
  });
  observer.observe(root, {
    childList: true, subtree: true, attributeFilter: ["data-viewport-loading"]
  });
})();`;
