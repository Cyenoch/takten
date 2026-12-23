import type { App } from "@takten/core";
import type { PlatformInput } from "@takten/platform";
import { Render, screenRay3D, type ScreenRay3D } from "@takten/render";
import { action, reset, strike, commands, setupBase, abilities } from "./rules";

export function controls(app: App, input: PlatformInput) {
  const render = app.get(Render);
  const bytes = action.bytes(app.world);
  const payload = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let aimX = 0,
    aimY = 0,
    orbit = 0;
  let drag: { id: number; x: number; y: number; orbiting: boolean } | undefined;
  const pending: (ScreenRay3D | number)[] = [];
  let restart = false;
  let resize = 0;
  function clear() {
    aimX = aimY = orbit = 0;
    drag = undefined;
    resize = 0;
    pending.length = 0;
    restart = false;
  }
  app.onTimelineSeek(clear);
  app.onExecutionPhaseChange(clear);
  function shoot(x: number, y: number) {
    const view = render.displayedViews[0];
    if (view?.kind !== "3d") return;
    const ray = screenRay3D(view, x, y);
    if (ray) pending.push(ray);
  }
  app.onDispose(
    input.onEvent((e) => {
      if (app.executionPhase !== "playing" || !app.stepHookEnabled("input.sample")) return;
      const { width, height } = render.size;
      const unit = Math.min(width, height);
      if (e.type === "keydown") {
        const index = abilities.findIndex((_, i) => e.code === "Digit" + (i + 1));
        if (index >= 0) pending.push(setupBase + index);
        if (Object.hasOwn(commands, e.code))
          pending.push(commands[e.code as keyof typeof commands]);
        switch (e.code) {
          case "BracketLeft":
            resize--;
            break;
          case "BracketRight":
            resize++;
            break;
          case "KeyR":
            restart = true;
            break;
          case "KeyA":
            orbit -= 0.1;
            break;
          case "KeyD":
            orbit += 0.1;
            break;
          case "ArrowLeft":
            aimX -= 0.025;
            break;
          case "ArrowRight":
            aimX += 0.025;
            break;
          case "ArrowUp":
            aimY -= 0.025;
            break;
          case "ArrowDown":
            aimY += 0.025;
            break;
          case "Space":
            shoot(width / 2 + aimX * unit, height / 2 + aimY * unit);
            break;
        }
        aimX = Math.max(-0.45, Math.min(0.45, aimX));
        aimY = Math.max(-0.45, Math.min(0.45, aimY));
      } else if (e.type === "pointerdown" && e.buttons & 1) {
        drag = { id: e.id, x: e.x, y: e.y, orbiting: false };
      } else if (e.type === "pointermove" && drag?.id === e.id) {
        const dx = e.x - drag.x;
        if (drag.orbiting || Math.abs(dx) > 6) {
          drag.orbiting = true;
          orbit -= (dx * 6) / width;
          drag.x = e.x;
        }
      } else if (e.type === "pointerup" && drag?.id === e.id) {
        if (!drag.orbiting && Math.abs(drag.x - e.x) <= 6 && Math.abs(drag.y - e.y) <= 6) {
          aimX = (e.x - width / 2) / unit;
          aimY = (e.y - height / 2) / unit;
          shoot(e.x, e.y);
        }
        drag = undefined;
      } else if (e.type === "pointercancel") drag = undefined;
    }),
  );
  return {
    clear,
    select(index: number) {
      pending.push(setupBase + index);
    },
    dodge() {
      pending.push(commands.ShiftLeft);
    },
    reset() {
      restart = true;
    },
    get aim() {
      return { x: aimX, y: aimY };
    },
    sample() {
      if (restart) {
        clear();
        action.send(app.world, reset);
        return;
      }
      payload.setInt32(4, resize, true);
      resize = 0;
      payload.setFloat64(8, orbit, true);
      orbit = 0;
      const ray = pending.shift();
      if (ray === undefined) return;
      if (typeof ray === "number") {
        action.send(app.world, ray);
        return;
      }
      action.send(app.world, strike);
      const { origin, direction } = ray;
      payload.setFloat64(16, origin.x, true);
      payload.setFloat64(24, origin.y, true);
      payload.setFloat64(32, origin.z, true);
      payload.setFloat64(40, direction.x, true);
      payload.setFloat64(48, direction.y, true);
      payload.setFloat64(56, direction.z, true);
    },
  };
}
