import { LAUNCHER_FAVICON_HREF, LAUNCHER_STYLES } from "./launcherStyles";
export { LAUNCHER_SCRIPT } from "./launcherScript";

/**
 * Strict Content-Security-Policy for the sandboxed Launcher loopback page (`electrobun.md` §2 rule 2):
 * - `script-src 'self'` (no inline scripts, no eval);
 * - `style-src 'unsafe-inline'` without hash/nonce so WebKit runtime styles apply;
 * - `frame-src 'none'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`.
 */
export const LAUNCHER_CSP =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

export const LAUNCHER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${LAUNCHER_CSP}">
<title>Takten — Project Launcher</title>
<link rel="icon" href="${LAUNCHER_FAVICON_HREF}">
<style>
${LAUNCHER_STYLES}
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
