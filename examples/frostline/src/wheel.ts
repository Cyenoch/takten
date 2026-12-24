import type { App } from "@takten/core";
import { LiveInput, readInput } from "@takten/input";
import { detCos, detSin } from "@takten/math";
import { MeshWriter } from "@takten/render";
import {
  Box,
  Column,
  Drawing,
  Image,
  Show,
  Text,
  computed,
  onCleanup,
  signal,
  useFrame,
  useUi,
  type Signal,
  type UiPointerEvent,
} from "@takten/ui";
import { sectorAtVector } from "@takten/ui-kit";
import { icons, itemName } from "./equipment";
import { controls } from "./input";
import { lime, type Prompts } from "./menus";
import {
  isGun,
  slots,
  supplies,
  type Equipment,
  type Fighter,
  type Item,
  type Match,
} from "./state";

type Source =
  | { kind: "key"; origin?: { readonly x: number; readonly y: number } }
  | { kind: "pad" }
  | { kind: "touch"; item: Item; id: number; x: number; y: number };
export type Panel =
  | { kind: "play" | "map" | "bag" | "pause" }
  | { kind: "holding"; source: Source; opensAt: number }
  | { kind: "wheel"; source: Source };
const top = -Math.PI / 2;
const choices = (source: Source) => (source.kind === "touch" ? supplies : slots);
const blocksGameplay = (kind: Panel["kind"]) => kind !== "play" && kind !== "holding";

export function combatMenus(
  app: App,
  match: Match,
  hero: Fighter,
  prompts: Prompts,
  mode: Signal<Panel>,
) {
  const ui = useUi();
  const live = app.get(LiveInput);
  const input = readInput(app, controls);
  const selected = signal<number | undefined>(undefined);
  const game = () => mode().kind === "play";
  const active = () => match.phase === "active";
  let inspecting = false;
  const pulse = (action: string) => {
    ui.input.press(action);
    ui.input.release(action);
  };

  function setInspect(on: boolean) {
    if (inspecting === on) return;
    inspecting = on;
    if (on) ui.input.press("inspect");
    else ui.input.release("inspect");
  }

  function change(next: Panel) {
    const current = mode.peek();
    if (current.kind === next.kind) return;
    // Only assert "inspect" when an overlay/wheel actually opens — never during the 200ms
    // "holding" tap window so quick weapon-swap taps do not stall aiming or sliding.
    setInspect(blocksGameplay(next.kind));
    mode.set(next);
  }
  const close = () => change({ kind: "play" });
  const pause = () => {
    if (active()) change({ kind: "pause" });
  };
  const toggle = (kind: "bag" | "map") => {
    if (!active()) return;
    if (mode.peek().kind === kind) close();
    else change({ kind });
  };
  function start(source: Source) {
    if (!active() || !game()) return;
    selected.set(undefined);
    change({ kind: "holding", source, opensAt: ui.time + 0.2 });
  }
  function point(source: Source, x: number, y: number, deadzone: number) {
    selected.set(sectorAtVector(x, y, deadzone, choices(source).length, top));
  }
  function release() {
    const state = mode.peek();
    if (!("source" in state)) return;
    const { source } = state;
    const index = selected.peek();
    close();
    if (state.kind === "holding") {
      pulse(source.kind === "touch" ? source.item : "swap");
    } else if (index !== undefined) {
      const slot = choices(source)[index]!;
      if (isGun(slot) || hero[slot]) pulse(slot);
    }
  }
  const drag = (e: UiPointerEvent) => {
    const state = mode.peek();
    if (!("source" in state) || state.source.kind !== "touch" || state.source.id !== e.id)
      return false;
    const dx = e.x - state.source.x,
      dy = e.y - state.source.y;
    point(state.source, dx, dy, 17);
    if (state.kind === "holding" && selected.peek() !== undefined)
      change({ kind: "wheel", source: state.source });
    return true;
  };
  const touch = (item: () => Item) => ({
    onPointerDown(e: UiPointerEvent) {
      if (!game()) return;
      e.capture();
      start({ kind: "touch", item: item(), id: e.id, x: e.x, y: e.y });
    },
    onPointerMove: drag,
    onPointerCancel(e: UiPointerEvent) {
      const state = mode.peek();
      if ("source" in state && state.source.kind === "touch" && state.source.id === e.id) close();
    },
    onPointerUp(e: UiPointerEvent) {
      if (drag(e)) release();
    },
  });

  useFrame(() => {
    if (!active()) return close();
    if (live.justPressed("pause")) {
      if (game()) pause();
      else close();
      return;
    }
    if (game()) {
      if (live.justPressed("map")) return toggle("map");
      if (live.justPressed("bag")) return toggle("bag");
      if (live.justPressed("wheel")) {
        if (prompts.pad()) {
          start({ kind: "pad" });
        } else {
          const mouse = ui.pointer.mousePosition;
          const ptr = input.pointer;
          const scale = ui.viewport.peek().scale;
          const origin = mouse
            ? { x: mouse.x, y: mouse.y }
            : ptr.seen && ptr.canvasHeight
              ? { x: ptr.x / scale, y: ptr.y / scale }
              : undefined;
          start({ kind: "key", origin });
        }
      }
    }
    const state = mode.peek();
    if (!("source" in state)) return;
    const { source } = state;
    if (source.kind === "pad" && live.gamepads.length === 0) return close();
    if (state.kind === "holding" && ui.time >= state.opensAt) change({ kind: "wheel", source });
    if (source.kind === "touch") return;
    const stick = input.vector("aim");
    if (source.kind === "pad" || stick.x || stick.y) {
      point(source, stick.x, stick.y, 0.36);
    } else {
      const vp = ui.viewport.peek();
      const liveMouse = ui.pointer.mousePosition;
      const ptr = input.pointer;
      const curX = liveMouse ? liveMouse.x : ptr.seen ? ptr.x / vp.scale : undefined;
      const curY = liveMouse ? liveMouse.y : ptr.seen ? ptr.y / vp.scale : undefined;
      if (curX !== undefined && curY !== undefined) {
        const originX = source.origin?.x ?? vp.width / 2;
        const originY = source.origin?.y ?? vp.height / 2;
        point(source, curX - originX, curY - originY, 26);
      }
    }
    if (live.justReleased("wheel") || !live.isDown("wheel")) release();
  });
  onCleanup(() => {
    close();
    setInspect(false);
  });
  const wheel = () =>
    Show(
      () => mode().kind === "wheel",
      () => {
        const current = mode.peek();
        return current.kind === "wheel"
          ? dial(hero, prompts, selected, choices(current.source))
          : null;
      },
    );
  return { mode, close, toggle, pause, touch, pulse, wheel };
}
export type CombatMenus = ReturnType<typeof combatMenus>;

function dial(
  hero: Fighter,
  prompts: Prompts,
  selected: () => number | undefined,
  items: readonly Equipment[],
) {
  const slice = (Math.PI * 2) / items.length;
  const ui = useUi();
  const diameter = () =>
    Math.min(items === supplies ? 316 : 392, ui.viewport().height - 24, ui.viewport().width - 20);
  const current = computed(() => items[selected() ?? -1]);
  const available = (i: number) => isGun(items[i]!) || hero[items[i]!] > 0;
  return Box(
    {
      position: "absolute",
      inset: 0,
      align: "center",
      justify: "center",
      hit: "block",
      enter: prompts.reduced() ? false : { opacity: 0, scale: 0.92, transition: "fast" },
      exit: prompts.reduced() ? false : { opacity: 0, transition: "fast" },
    },
    Box(
      { width: diameter, height: diameter, align: "center", justify: "center", hit: "ignoreAll" },
      [
        Drawing({
          position: "absolute",
          inset: 0,
          draw(width) {
            const mesh = new MeshWriter();
            const radius = width / 2;
            const vertex = (a: number, r: number, color: number) =>
              mesh.vertex(radius + detCos(a) * r, radius + detSin(a) * r, 0, 0, color);
            for (let i = 0; i < items.length; i++) {
              const hot = i === selected();
              const locked = !available(i);
              const equipped = items[i] === hero.weapon;
              const inner = hot && !locked ? 0x607732ee : 0x071729ed;
              const outer = hot && !locked ? 0x415332f6 : locked ? 0x0d182ba5 : 0x162c43ea;
              const accent = locked
                ? 0x677280b8
                : hot
                  ? 0xd4fa38ff
                  : equipped
                    ? 0x72ecffff
                    : 0xc3d9ef66;
              const edge = radius - (hot && !locked ? 0 : 6);
              for (let step = 0; step <= 20; step++) {
                const a = top + slice * (i - 0.5) + 0.012 + ((slice - 0.024) * step) / 20;
                const v = vertex(a, radius * 0.405, inner);
                vertex(a, edge - 3, outer);
                vertex(a, edge - (hot ? 4 : 2), accent);
                vertex(a, edge, accent);
                if (step) {
                  mesh.quad(v - 4, v - 3, v + 1, v);
                  mesh.quad(v - 2, v - 1, v + 3, v + 2);
                }
              }
            }
            return mesh.build();
          },
        }),
        ...items.map((slot, i) => {
          const hot = () => selected() === i;
          return Column(
            {
              position: "absolute",
              align: "center",
              justify: "center",
              gap: 2,
              left: () => diameter() * (0.5 + detCos(top + slice * i) * 0.34) - 48,
              top: () => diameter() * (0.5 + detSin(top + slice * i) * 0.34) - 29,
              width: 96,
              height: 58,
              opacity: () => (available(i) ? 1 : 0.42),
              opacityMode: "cascade",
              scale: () => (hot() && !prompts.reduced() ? 1.1 : 1),
              transition: () => (prompts.reduced() ? "none" : "fast"),
            },
            [
              Image({ src: icons[slot], width: () => Math.min(94, diameter() * 0.26), height: 32 }),
              Text(() => String(hero[slot]), {
                fontSize: 14,
                fontWeight: "bold",
                color: () => (hot() ? lime : "#f1f9ff"),
                tabularNumbers: true,
              }),
            ],
          );
        }),
        Column(
          {
            radius: "full",
            background: "#071524ef",
            width: () => diameter() * 0.39,
            height: () => diameter() * 0.39,
            justify: "center",
            align: "center",
            gap: 3,
          },
          [
            Text(
              () => (current() ? itemName(current()!, prompts) : prompts.label("Cancel", "取消")),
              {
                fontSize: 14,
                fontWeight: "bold",
                textAlign: "center",
                maxWidth: () => diameter() * 0.34,
              },
            ),
            Text(
              () => {
                const chosen = current();
                if (chosen === undefined) return "";
                if (!available(selected()!)) return prompts.label("Empty", "已用完");
                if (chosen === hero.weapon) return prompts.label("Equipped", "已装备");
                return prompts.label("Release to equip", "松开装备");
              },
              {
                fontSize: 12,
                color: () => (current() === hero.weapon ? "#72ecff" : lime),
              },
            ),
          ],
        ),
      ],
    ),
  );
}
