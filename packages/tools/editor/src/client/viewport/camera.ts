import { view2D, type RenderSize, type View2D } from "@takten/render";
import type { Rect } from "@takten/math";

import { Store } from "../store";

const MIN_ZOOM = 0.02;
const MAX_ZOOM = 64;
/** Milliseconds. */
const GLIDE = 180;

const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

interface CameraState {
  readonly x: number;
  readonly y: number;
  /** Screen pixels per world unit. */
  readonly zoom: number;
}

interface Spot {
  readonly x: number;
  readonly y: number;
}

/** How a document was looked at, and where on the page the middle of the view was. */
interface Place {
  readonly state: CameraState;
  readonly middle: Spot | null;
}

/** Where the edit view looks. `x`, `y` is the world point in its centre. */
export class EditCamera extends Store<CameraState> {
  private gliding: { dx: number; dy: number; readonly start: number; done: number } | null = null;
  /** Changes whenever somebody moves the view, but not when a panel beside it comes or goes. */
  moves = 0;
  /** By document. A page that loads again because the code has changed goes on where it was. */
  private readonly storage: Storage;
  private readonly key: string;
  private readonly places: Map<string, Place>;
  private file: string | null = null;
  private middle: Spot | null = null;

  constructor(storage: Storage, key = "takten-editor.places") {
    super({ x: 0, y: 0, zoom: 1 });
    this.storage = storage;
    this.key = key;
    this.places = new Map(JSON.parse(storage.getItem(key) ?? "[]") as [string, Place][]);
  }

  /** Flushes the current document's camera position into storage. */
  save(): void {
    this.leave();
    this.storage.setItem(this.key, JSON.stringify([...this.places]));
  }

  /**
   * Saves camera positions on `pagehide`. Calling the returned stop function flushes once
   * and detaches the listener so unloaded plugins do not retain stale cameras.
   */
  persist(
    target: Pick<EventTarget, "addEventListener" | "removeEventListener"> = window,
  ): () => void {
    const onPageHide = () => this.save();
    target.addEventListener("pagehide", onPageHide);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      try {
        this.save();
      } finally {
        target.removeEventListener("pagehide", onPageHide);
      }
    };
  }

  /** Goes to where the document was looked at last. False if it never was. */
  open(file: string): boolean {
    this.leave();
    this.file = file;
    const place = this.places.get(file);
    if (!place) return false;
    this.set(place.state);
    // The panels beside it may be others now.
    if (place.middle && this.middle) this.keep(place.middle, this.middle);
    return true;
  }

  private leave(): void {
    if (this.file !== null) {
      this.places.set(this.file, { state: this.state, middle: this.middle });
    }
  }

  view({ width, height }: RenderSize, clearColor: number): View2D {
    const viewport = { x: 0, y: 0, width, height };
    return view2D({ ...this.state, rotation: 0, viewport, clearColor });
  }

  /** In screen pixels. */
  pan(dx: number, dy: number): void {
    this.moves++;
    this.shift(dx, dy);
  }

  /** The middle of the view is there on the page now. The picture stays where it was, unless it was made for this. */
  centre(middle: Spot, isFramed = false): void {
    if (this.middle && !isFramed) this.keep(this.middle, middle);
    this.middle = middle;
  }

  private keep(before: Spot, now: Spot): void {
    if (before.x === now.x && before.y === now.y) return;
    this.shift(before.x - now.x, before.y - now.y);
  }

  private shift(dx: number, dy: number): void {
    const { x, y, zoom } = this.state;
    this.set({ x: x - dx / zoom, y: y - dy / zoom });
  }

  /** Pans so that the eye can follow. */
  glide(dx: number, dy: number): void {
    const moves = dx !== 0 || dy !== 0;
    this.gliding = moves ? { dx, dy, start: performance.now(), done: 0 } : null;
  }

  /** Before each picture, so that what is pressed is where the picture shows it. */
  advance(): void {
    const { gliding } = this;
    if (!gliding) return;
    const part = Math.min(1, (performance.now() - gliding.start) / GLIDE);
    const next = 1 - (1 - part) ** 3;
    this.pan(gliding.dx * (next - gliding.done), gliding.dy * (next - gliding.done));
    gliding.done = next;
    if (part === 1) this.gliding = null;
  }

  /** Ends a glide where it is. */
  stay(): void {
    this.gliding = null;
  }

  /** Keeps the world point `at` where it is on screen. */
  zoomAt(factor: number, at: { readonly x: number; readonly y: number }): void {
    if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return;
    const { x, y, zoom } = this.state;
    const next = clampZoom(zoom * factor);
    if (next === zoom) return;
    this.moves++;
    const keep = zoom / next;
    this.set({ zoom: next, x: at.x + (x - at.x) * keep, y: at.y + (y - at.y) * keep });
  }

  /** Shows all of `rect` with a margin in the part `free` of the view; a point only comes to its centre. */
  frame(rect: Rect, size: RenderSize, free: Rect = { x: 0, y: 0, ...size }): void {
    this.moves++;
    this.gliding = null;
    const fit = Math.min(free.width / rect.width, free.height / rect.height) * 0.8;
    const zoom = Number.isFinite(fit) ? clampZoom(Math.min(fit, 4)) : this.state.zoom;
    this.set({
      x: rect.x + rect.width / 2 - (free.x + free.width / 2 - size.width / 2) / zoom,
      y: rect.y + rect.height / 2 - (free.y + free.height / 2 - size.height / 2) / zoom,
      zoom,
    });
  }
}
