import { landscapeScript } from "./loadingTiles";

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
    document.getElementById("library-filters").hidden = isCreate;
    document.getElementById("library-heading").textContent = state.tab === "pinned" ? "Pinned" : "Projects";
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

  function closeOverflowMenu(restoreFocus = false) {
    if (state.openMenuDir === null && overflowMenuEl.hidden) return;
    state.openMenuDir = null;
    overflowMenuEl.hidden = true;
    overflowMenuEl.inert = true;
    const expanded = projectListEl.querySelector('.more-btn[aria-expanded="true"]');
    if (expanded) {
      expanded.setAttribute("aria-expanded", "false");
      if (restoreFocus) expanded.focus({preventScroll:true});
    }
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
    const svg = makeSvg(40, 40, "0 0 40 40");
    svg.setAttribute("stroke", "none");
    svg.setAttribute("fill", "currentColor");
    const back = document.createElementNS(SVG_NS, "path");
    back.setAttribute("d", "M2 8H4V6H16V8H18V10H36V12H38V32H2Z");
    back.setAttribute("opacity", ".52");
    const front = document.createElementNS(SVG_NS, "path");
    front.setAttribute("d", "M2 16H4V14H36V16H38V32H36V34H4V32H2Z");
    svg.append(back, front);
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
    const previous = state.tab;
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
      if (previous === "create") document.getElementById("btn-goto-create").focus();
    }
    if (previous !== nextTab) {
      const panel = isCreate ? createViewEl : projectListEl;
      for (const motion of panel.getAnimations()) motion.cancel();
      if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        panel.animate([{opacity: .55, transform: "translateY(6px)"}, {opacity: 1, transform: "none"}],
          {duration: 170, easing: getComputedStyle(panel).getPropertyValue("--ease-ui")});
      }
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
    overflowMenuEl.inert = false;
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
    const center = rect.left + rect.width / 2 - left;
    overflowMenuEl.style.transformOrigin = center + "px " + (top > rect.top ? "top" : "bottom");
    overflowMenuEl.scrollTop = 0;
    overflowMenuEl.querySelector("button").focus({preventScroll: true});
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
        e.stopPropagation();
        triggerOpen();
      }
    });

    const titleText = displayTitleOf(project);
    const emblem = document.createElement("div");
    emblem.className = "project-icon";
    emblem.setAttribute("aria-hidden", "true");
    const initial = document.createElement("span");
    initial.textContent = Array.from(titleText)[0]?.toUpperCase() || "";
    emblem.dataset.tone = canOpen ? String(project.name.codePointAt(0) % 4) : "missing";
    emblem.append(makeProjectFolderSvg(), initial);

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
    const timeSpan = document.createElement("time");
    timeSpan.className = "project-time";
    timeSpan.textContent = timeText;
    if (timeText) timeSpan.title = "Last opened " + new Date(project.lastOpenedAt).toLocaleString();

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
        const restorePin = document.activeElement === pinBtn;
        applyProjects(res.projects);
        if (restorePin) {
          const row = Array.from(projectListEl.children).find(el => el.dataset.projectDir === project.canonicalDir);
          const next = row?.querySelector(".pin-btn") || projectListEl.querySelector(".pin-btn") ||
            document.querySelector(".nav-btn[aria-current]");
          next?.focus();
        }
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

    card.append(emblem, body, timeSpan, actions);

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
        el.focus({preventScroll: true});
        el.scrollIntoView({ block: "nearest" });
      }
    }
  }

  for (const btn of document.querySelectorAll(".nav-btn, .sidebar-util-btn")) {
    const label = btn.querySelector(".nav-btn-label span, .sidebar-util-btn span").textContent;
    btn.setAttribute("aria-label", label);
    btn.title = label;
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

  window.addEventListener("resize", () => closeOverflowMenu(true));
  document.querySelector(".content").addEventListener("scroll", () => closeOverflowMenu(true));
  overflowMenuEl.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      closeOverflowMenu(true);
      return;
    }
    const items = Array.from(overflowMenuEl.querySelectorAll("button"));
    const index = items.indexOf(document.activeElement);
    const next = {
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (index + items.length - 1) % items.length,
      Home: 0,
      End: items.length - 1,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    items[next].focus();
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!overflowMenuEl.hidden) {
        e.preventDefault();
        closeOverflowMenu(true);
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
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (key === "k" || key === "f")) {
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

;(() => {
  const root = document.querySelector(".sidebar");
  ${landscapeScript("launcher")}
})();
`;
