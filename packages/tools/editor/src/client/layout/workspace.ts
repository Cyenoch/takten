import { Debouncer, Throttler } from "@tanstack/react-pacer";
import type { PointerEvent as ReactPointerEvent } from "react";

import type { EditorService, Panel } from "../editor";
import { t } from "../messages";
import { Store } from "../store";
import { dropAt, type Box, type Drop, type Places } from "./drop";
import {
  arrange,
  CANVAS,
  PLAY_CANVAS_WIDTH,
  close,
  complete,
  fold,
  LIMITS,
  move,
  pin,
  reopen,
  resize,
  sameLayout,
  SIDES,
  sideOf,
  split,
  unfold,
  type Layout,
  type PanelPlace,
  type ShownRegion,
  type Side,
  type Split,
  type Target,
} from "./model";
import { openPopout, rejoinPopout } from "./popout";
import { PRESETS, type PresetName } from "./presets";
import { UserError } from "../userError";

/** What is above and below the space that the regions share. */
const FRAME_HEIGHT = 80;
const MAX_EARLIER = 50;
/** Pixels the pointer moves before an auto-opened panel under it takes a press. */
const AWAKE_AFTER = 3;
/** Double-click window during which an auto-opened tool panel lets the second click hit the canvas. */
const AWAKE_WINDOW_MS = 350;

const isCanvasTarget = (target: EventTarget | null): boolean =>
  typeof Element !== "undefined" &&
  target instanceof Element &&
  target.closest("[data-canvas]") !== null;

/** The layout in use and everything that differs from the presets. Kept per project on this machine. */
interface Saved {
  readonly current: string;
  /** Changed presets by their name, and own layouts by `ownKey`. */
  readonly layouts: Readonly<Record<string, Layout>>;
}

/** Own layouts can have the name of a preset. */
const OWN = "own:";
const ownKey = (name: string) => OWN + name;
/** Undefined for a preset. */
export const ownName = (key: string): string | undefined =>
  key.startsWith(OWN) ? key.slice(OWN.length) : undefined;

export interface WorkspaceState extends Saved {
  readonly layout: Layout;
  /** What is on the screen. */
  readonly regions: Readonly<Record<Side, ShownRegion>>;
  /** Panels that lie over the canvas, opened from an edge at the sides. */
  readonly floats: Readonly<Partial<Record<Side, string>>>;
  /** Panels the user has opened, the latest first. */
  readonly choices: readonly string[];
  readonly away: ReadonlyMap<string, Window>;
  /** A size that is being dragged and not in the layout yet. */
  readonly sizing: { readonly side: Side; readonly size: number } | Split | null;
  /** A panel that is being dragged. */
  readonly drag: {
    readonly id: string;
    readonly drop: Drop | null;
    readonly at: { readonly x: number; readonly y: number };
  } | null;
  /** Layouts to go back to, the latest last. */
  readonly earlier: readonly Saved[];
}

const isDocked = (panel: Panel): panel is Panel & { readonly area: Side } =>
  SIDES.some((side) => side === panel.area);

export const isTool = (panel: Panel): boolean => panel.when !== undefined;

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

/** Where the panels are. Every change of the layout can be undone; what comes and goes by itself is not a change. */
export class Workspace extends Store<WorkspaceState> {
  private relevant: ReadonlySet<string> = new Set();
  private empty: ReadonlySet<string> = new Set();
  private hasSession = false;
  private places: readonly PanelPlace[] = [];
  private pressed = false;
  /** Where the last press ended, in the main window. */
  lastPress: {
    readonly x: number;
    readonly y: number;
    readonly canvas: boolean;
    readonly at: number;
  } | null = null;
  /** Temporary click-through guard only when a canvas click auto-opens a tool panel under the cursor. */
  awake: { readonly x: number; readonly y: number; readonly until: number } | null = null;
  private readonly persist = new Debouncer(
    (saved: Saved) => {
      localStorage.setItem(this.key, JSON.stringify(saved));
    },
    { wait: 200 },
  );

  constructor(
    private readonly editor: EditorService,
    private readonly key: string,
  ) {
    const text = localStorage.getItem(key);
    const stored: Saved =
      text === null ? { current: "default", layouts: {} } : (JSON.parse(text) as Saved);
    const { current } = stored;
    // The preset of an earlier version may be gone.
    const isKnown =
      current in PRESETS || (ownName(current) !== undefined && current in stored.layouts);
    const saved = isKnown ? stored : { ...stored, current: "default" };
    const layout = saved.layouts[saved.current] ?? PRESETS[saved.current as PresetName];
    const none = new Set<string>();
    const now = { panels: [], relevant: none, empty: none, away: none, choices: [] };
    super({
      ...saved,
      layout,
      regions: arrange(layout, { ...now, width: 0, height: 0 }),
      floats: {},
      choices: [],
      away: new Map(),
      sizing: null,
      drag: null,
      earlier: [],
    });
  }

  /** Once every panel is there. Returns the function that stops it. */
  follow(): () => void {
    const { editor } = this;
    const look = () => this.look();
    const down = () => void (this.pressed = true);
    // After whatever the press itself does.
    const up = (event: PointerEvent) => {
      this.pressed = false;
      const canvas = event.type === "pointerup" && isCanvasTarget(event.target);
      this.lastPress = {
        x: Number.isFinite(event.clientX) ? event.clientX : 0,
        y: Number.isFinite(event.clientY) ? event.clientY : 0,
        canvas,
        at: Date.now(),
      };
      if (!canvas) this.awake = null;
      setTimeout(look);
    };
    const resizeThrottler = new Throttler(() => this.refresh(), { wait: 50 });
    const resized = () => resizeThrottler.maybeExecute();
    const flushPersist = () => this.persist.flush();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("resize", resized);
    window.addEventListener("pagehide", flushPersist);
    const stops = [
      editor.ui,
      editor.connection,
      editor.running,
      editor.extensions,
      editor.view,
    ].map((store) => store.subscribe(look));
    look();
    return () => {
      resizeThrottler.cancel();
      this.persist.flush();
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("resize", resized);
      window.removeEventListener("pagehide", flushPersist);
      for (const stop of stops) stop();
    };
  }

  panel(id: string): Panel {
    const panel = this.editor.extensions.state.panels.find((p) => p.id === id);
    if (!panel) throw new Error(`[editor] there is no panel "${id}"`);
    return panel;
  }

  get panels(): readonly Panel[] {
    return this.editor.extensions.state.panels.filter(isDocked);
  }

  /** Whether the layout differs from the preset it comes from. */
  get changed(): boolean {
    const { current, layouts } = this.state;
    return ownName(current) === undefined && current in layouts;
  }

  /** Whether a panel is currently shown in a docked region, floating over the canvas, or popped out. */
  isOpen(id: string): boolean {
    const { regions, floats, away } = this.state;
    return (
      SIDES.some(
        (side) =>
          floats[side] === id || regions[side].groups.some((group) => group.tabs.includes(id)),
      ) || away.has(id)
    );
  }

  /** Puts the panel where the user sees it, and keeps it there. From a folded side, it opens above the canvas. */
  show(id: string): void {
    this.awake = null;
    const page = this.state.away.get(id);
    if (page) return page.focus();
    const { layout } = this.state;
    if (layout.closed.includes(id)) this.change(reopen(layout, id));
    const side = sideOf(this.state.layout, id);
    if (!side) throw new Error(`[editor] "${id}" has no place in the layout`);
    const isThere = this.state.regions[side].groups.some(({ tabs }) => tabs.includes(id));
    if (!isThere && side !== "bottom") {
      return this.set({ floats: { ...this.state.floats, [side]: id } });
    }
    const choices = [id, ...this.state.choices.filter((other) => other !== id)];
    if (isThere) this.refresh({ choices });
    else this.open(id, side, { choices });
  }

  /** Gives it space in its region, also if it is a tool for something else than what is selected. */
  private open(id: string, side: Side, change: Partial<WorkspaceState> = {}): void {
    const { layout } = this.state;
    const reopened = reopen(layout, id);
    const stays = isTool(this.panel(id)) && !this.relevant.has(id);
    const next = stays ? pin(reopened, id, true) : reopened;
    const unfolded = next.regions[side].mode === "open" ? next : unfold(next, side);
    if (sameLayout(layout, unfolded)) {
      this.refresh(change);
      return;
    }
    const { current, layouts } = this.state;
    this.save({ current, layouts: { ...layouts, [current]: unfolded } }, undefined, change);
  }

  /** Takes a panel away that lies over the canvas. */
  hideFloat(side: Side): void {
    this.awake = null;
    this.set({ floats: { ...this.state.floats, [side]: undefined } });
  }

  /** Gives a panel that lies over the canvas its own space. */
  dock(id: string): void {
    this.awake = null;
    const { layout, floats, choices } = this.state;
    const side = sideOf(layout, id);
    if (!side) return;
    const nextChoices = [id, ...choices.filter((other) => other !== id)];
    const keepFloat =
      side !== "bottom" && floats[side] !== undefined ? { floats: { ...floats, [side]: id } } : {};
    this.open(id, side, { choices: nextChoices, ...keepFloat });
  }

  moveTo(id: string, target: Target): void {
    this.comeBack(id);
    const { layout, regions } = this.state;
    const from = sideOf(layout, id);
    const next = move(layout, id, target);
    // Where nothing else is shown, the panel brings its width along.
    const keepsWidth =
      from !== undefined &&
      from !== target.side &&
      from !== "bottom" &&
      target.side !== "bottom" &&
      regions[target.side].groups.length === 0;
    this.change(keepsWidth ? resize(next, target.side, layout.regions[from].size) : next);
    this.show(id);
  }

  close(id: string): void {
    this.change(close(this.state.layout, id));
  }

  pin(id: string, pinned: boolean): void {
    this.change(pin(this.state.layout, id, pinned));
  }

  private firstAvailable(side: Side): string | undefined {
    const strip = this.state.regions[side].strip;
    return strip?.find((id) => !this.empty.has(id)) ?? strip?.at(0);
  }

  /** Opens a folded region as docked, docking an open float when there is room. */
  expand(side: Side): void {
    this.awake = null;
    const { layout, regions, floats } = this.state;
    if (regions[side].groups.length > 0) return;
    const floatId = floats[side];
    if (floatId !== undefined) {
      if (!regions[side].squeezed) this.dock(floatId);
      return;
    }
    const fallback = this.firstAvailable(side);
    if (layout.regions[side].mode !== "open") this.change(unfold(layout, side));
    if (this.state.regions[side].groups.length > 0) return;
    // The window is too small for it, or its panels have nothing to show yet.
    const id = this.firstAvailable(side) ?? fallback;
    if (id === undefined) return;
    if (this.state.regions[side].squeezed) this.show(id);
    else this.dock(id);
  }

  /** Folds a region that is open, and opens one that is not. */
  toggle(side: Side): void {
    this.awake = null;
    const { layout, regions, floats, choices } = this.state;
    const { groups, hasTool } = regions[side];
    if (groups.length > 0) {
      this.set({ choices: choices.filter((id) => sideOf(layout, id) !== side) });
      return this.change(fold(layout, side, hasTool));
    }
    if (floats[side] !== undefined && regions[side].squeezed) return this.hideFloat(side);
    this.expand(side);
  }

  private get canvasWidth(): number {
    return this.editor.running.state.resolved ? PLAY_CANVAS_WIDTH : CANVAS.width;
  }

  /** What the region can have without taking too much from the canvas. */
  limits(side: Side): readonly [number, number] {
    const [min, max] = LIMITS[side];
    const { regions } = this.state;
    const taken = (name: Side) => (regions[name].groups.length > 0 ? regions[name].size : 0);
    const room =
      side === "bottom"
        ? window.innerHeight - FRAME_HEIGHT - CANVAS.height
        : window.innerWidth - this.canvasWidth - taken(side === "left" ? "right" : "left");
    return [min, Math.max(min, Math.min(max, room))];
  }

  resize(side: Side, size: number): void {
    this.change(resize(this.state.layout, side, size));
  }

  split(change: Split): void {
    this.change(split(this.state.layout, change));
  }

  /** Only while a press or a key is handled: browsers do not open windows otherwise. */
  popOut(id: string): void {
    const page = openPopout(id, this.panel(id).title);
    if (page) this.join(id, page);
    else this.editor.report(new UserError(t.layout.noWindow));
  }

  /** Finds the windows again that were open before the page loaded. */
  rejoin(): void {
    const ids = JSON.parse(sessionStorage.getItem(this.key) ?? "[]") as string[];
    for (const id of ids) {
      const known = this.panels.find((panel) => panel.id === id);
      const page = known && rejoinPopout(id, known.title);
      if (page) this.join(id, page);
    }
  }

  use(current: string): void {
    if (current !== this.state.current) this.save({ current, layouts: this.state.layouts });
  }

  /** The preset as it was at first. */
  restore(): void {
    const { [this.state.current]: _, ...layouts } = this.state.layouts;
    this.save({ current: this.state.current, layouts });
  }

  /** What was changed is in the new layout now, and the one it came from is as it was before. */
  saveAs(name: string): void {
    const { layout, current: from } = this.state;
    const { [from]: changed, ...others } = this.state.layouts;
    const layouts = changed && ownName(from) !== undefined ? this.state.layouts : others;
    const current = ownKey(name);
    this.save({ current, layouts: { ...layouts, [current]: layout } });
  }

  /** Deletes the own layout in use. */
  remove(): void {
    const { [this.state.current]: _, ...layouts } = this.state.layouts;
    this.save({ current: "default", layouts });
  }

  undo(): void {
    const last = this.state.earlier.at(-1);
    if (last) this.save(last, this.state.earlier.slice(0, -1));
  }

  private change(layout: Layout): void {
    const { current, layouts } = this.state;
    if (!sameLayout(this.state.layout, layout))
      this.save({ current, layouts: { ...layouts, [current]: layout } });
  }

  private save(
    { current, layouts }: Saved,
    earlier?: readonly Saved[],
    change: Partial<WorkspaceState> = {},
  ): void {
    const { state } = this;
    const before = { current: state.current, layouts: state.layouts };
    this.refresh({
      ...change,
      current,
      layouts,
      earlier: earlier ?? [...state.earlier, before].slice(-MAX_EARLIER),
      // Another layout starts with what it is for.
      ...(current !== state.current && { floats: {}, choices: [] }),
    });
    this.persist.maybeExecute({ current, layouts });
  }

  /** Which tools fit now. While the pointer is down nothing moves: it may be drawing, or dragging something. */
  look(): void {
    if (this.pressed) return;
    const { panels, hasSession } = this;
    this.hasSession = this.editor.connection.state.source !== null;
    const relevant = new Set(panels.filter((panel) => panel.when?.()).map(({ id }) => id));
    const empty = new Set(panels.filter((panel) => panel.empty?.()).map(({ id }) => id));
    const same = this.places.length === panels.length;
    if (same && sameIds(relevant, this.relevant) && sameIds(empty, this.empty)) return;
    if (!same) {
      this.places = panels.map((panel) => ({
        id: panel.id,
        area: panel.area as Side,
        isTool: isTool(panel),
      }));
    }
    // What was opened before and has nothing left to show makes room for a tool that comes now.
    const isNew = (id: string) => !empty.has(id) && (!this.relevant.has(id) || this.empty.has(id));
    // Not for what a page finds that has just loaded again.
    const hasNewTool = hasSession && [...relevant].some(isNew);
    const from = this.lastPress;
    const now = Date.now();
    this.awake =
      hasNewTool && from !== null && from.canvas && now - from.at <= AWAKE_WINDOW_MS
        ? { x: from.x, y: from.y, until: from.at + AWAKE_WINDOW_MS }
        : null;
    this.relevant = relevant;
    this.empty = empty;
    const { choices } = this.state;
    this.refresh(hasNewTool ? { choices: choices.filter((id) => !empty.has(id)) } : {}, true);
  }

  private refresh(change: Partial<WorkspaceState> = {}, keepAwake = false): void {
    if (!keepAwake) this.awake = null;
    const { current, layouts, away, floats, choices } = { ...this.state, ...change };
    const stored = layouts[current] ?? PRESETS[current as PresetName];
    const layout = complete(stored, this.places);
    const regions = arrange(layout, {
      panels: this.places,
      relevant: this.relevant,
      empty: this.empty,
      away: new Set(away.keys()),
      choices,
      canvasWidth: this.canvasWidth,
      width: window.innerWidth,
      height: window.innerHeight - FRAME_HEIGHT,
    });
    // What has its own space again does not also lie over the canvas.
    const left = SIDES.filter((side) => {
      const id = floats[side];
      return (
        id !== undefined &&
        regions[side].groups.length === 0 &&
        !away.has(id) &&
        !layout.closed.includes(id) &&
        sideOf(layout, id) === side
      );
    });
    this.set({
      ...change,
      layout,
      regions,
      floats: Object.fromEntries(left.map((side) => [side, floats[side]])),
    });
  }

  private join(id: string, page: Window): void {
    page.addEventListener("pagehide", () => this.comeBack(id));
    this.setAway(new Map(this.state.away).set(id, page));
  }

  /** Puts a panel that has its own window back to its place. */
  comeBack(id: string): void {
    const away = new Map(this.state.away);
    const page = away.get(id);
    if (!page) return;
    away.delete(id);
    this.setAway(away);
    page.close();
  }

  private setAway(away: ReadonlyMap<string, Window>): void {
    sessionStorage.setItem(this.key, JSON.stringify([...away.keys()]));
    this.refresh({ away });
  }
}

/** Pixels that a press on a tab may move before it is a drag. */
const SLOP = 5;

function boxOf(element: Element): Box {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { left, top, width, height };
}

const marked = (name: string) => [...document.querySelectorAll<HTMLElement>(`[data-${name}]`)];

/** Nothing moves during a drag, so it is enough to look once. */
function measure(): Places | null {
  const [canvas] = marked("canvas");
  if (!canvas) return null;
  return {
    canvas: boxOf(canvas),
    groups: marked("group").map((element) => {
      const [side, index] = (element.dataset.group as string).split(" ");
      const head = element.querySelector<HTMLElement>("[data-tabs]");
      const headBox = head ? boxOf(head) : null;
      const listEl = head?.querySelector<HTMLElement>("[role=tablist]") ?? null;
      const endEl = head?.querySelector<HTMLElement>("[data-tabs-end]") ?? null;
      const endLeft = endEl ? boxOf(endEl).left : headBox ? headBox.left + headBox.width : 0;
      const list =
        headBox === null
          ? null
          : (() => {
              const rect = listEl ? boxOf(listEl) : headBox;
              const left = Math.max(headBox.left, rect.left);
              const right = Math.min(headBox.left + headBox.width, endLeft, rect.left + rect.width);
              return {
                left,
                top: headBox.top,
                width: Math.max(0, right - left),
                height: headBox.height,
              };
            })();
      const tabs = head
        ? [...head.querySelectorAll<HTMLElement>("[data-tab]")].flatMap((tab) => {
            const tabId = tab.dataset.tab;
            return tabId === undefined ? [] : [{ id: tabId, box: boxOf(tab) }];
          })
        : [];
      return {
        side: side as Side,
        index: Number(index),
        box: boxOf(element),
        head: headBox,
        list,
        tabs,
      };
    }),
    strips: marked("strip").map((element) => ({
      side: element.dataset.strip as Side,
      box: boxOf(element),
    })),
  };
}

/**
 * Whoever presses again where they just clicked on the canvas means the canvas, not a tool panel
 * that has auto-opened under the cursor since.
 */
export function attachAwake(workspace: Workspace, element: HTMLElement): (() => void) | undefined {
  const from = workspace.awake;
  if (!from) return undefined;
  const remaining = from.until - Date.now();
  if (remaining <= 0) {
    workspace.awake = null;
    return undefined;
  }
  const { left, right, top, bottom } = element.getBoundingClientRect();
  if (from.x < left || from.x > right || from.y < top || from.y > bottom) return undefined;
  element.style.pointerEvents = "none";
  const end = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const restore = () => {
    element.style.pointerEvents = "";
    if (timer !== undefined) clearTimeout(timer);
    end.abort();
  };
  const wake = () => {
    workspace.awake = null;
    restore();
  };
  timer = setTimeout(wake, remaining);
  window.addEventListener(
    "pointermove",
    ({ clientX, clientY }) => {
      if (Math.hypot(clientX - from.x, clientY - from.y) > AWAKE_AFTER) wake();
    },
    { signal: end.signal },
  );
  return restore;
}

/** Follows the pointer from a press on a tab. Escape or window blur takes the drag back. */
export function dragPanel(workspace: Workspace, id: string, event: ReactPointerEvent<HTMLElement>) {
  if (event.button !== 0 || event.pointerType === "touch") return;
  const { clientX, clientY, pointerId } = event;
  const stop = new AbortController();
  const options = { capture: true, signal: stop.signal };
  let places: Places | null = null;
  const finish = () => {
    stop.abort();
    workspace.set({ drag: null });
  };
  const moved = (now: globalThis.PointerEvent) => {
    if (now.pointerId !== pointerId) return;
    const far = Math.hypot(now.clientX - clientX, now.clientY - clientY) > SLOP;
    if (!places && !far) return;
    places ??= measure();
    if (!places) return;
    workspace.set({
      drag: {
        id,
        drop: dropAt(now.clientX, now.clientY, places, id),
        at: { x: now.clientX, y: now.clientY },
      },
    });
  };
  const up = (now: globalThis.PointerEvent) => {
    if (now.pointerId !== pointerId) return;
    const { drag } = workspace.state;
    finish();
    if (drag?.drop) workspace.moveTo(id, drag.drop.target);
  };
  const cancel = (now: globalThis.PointerEvent) => {
    if (now.pointerId !== pointerId) return;
    finish();
  };
  const key = (now: KeyboardEvent) => {
    if (now.key !== "Escape" || !places) return;
    now.preventDefault();
    now.stopPropagation();
    finish();
  };
  window.addEventListener("pointermove", moved, options);
  window.addEventListener("pointerup", up, options);
  window.addEventListener("pointercancel", cancel, options);
  window.addEventListener("keydown", key, options);
  // Blur does not bubble; capture on window would cancel on inner control blur.
  window.addEventListener("blur", finish, { signal: stop.signal });
}
