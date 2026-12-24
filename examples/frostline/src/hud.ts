import { AudioMixer } from "@takten/audio";
import type { App } from "@takten/core";
import { LiveInput } from "@takten/input";
import type { PlatformApi } from "@takten/platform";
import { Show, UiApi, onCleanup, poll, pollStore, signal } from "@takten/ui";
import { fieldPanel } from "./backpack";
import { combatMenus, type Panel } from "./wheel";
import { battlefield } from "./battlefield";
import { type Prompts, pauseMenu, title, results } from "./menus";
import { Round, Soldier, relayEntity } from "./state";

export function hud(app: App, platform: PlatformApi, portrait: number) {
  const ui = app.get(UiApi);
  const live = app.get(LiveInput);
  const player = relayEntity(app.world, "player");
  const zh = platform.languages[0]?.startsWith("zh");
  const touchScreen = platform.input.getCapabilities?.().hasTouch === true;
  const mode = signal<Panel>({ kind: "play" });
  const unmount = ui.mount(
    () => {
      const device = poll(() => live.activeDevice()?.kind);
      const prompts: Prompts = {
        label: (en, cn) => (zh ? cn : en),
        touch: () => device() === "touch" || (!device() && touchScreen),
        pad: () => device() === "gamepad",
        reduced: poll(() => platform.getDisplay?.().reducedMotion ?? false),
      };
      const match = pollStore(() => app.world.get(player, Round));
      const hero = pollStore(() => app.world.get(player, Soldier));
      const menu = combatMenus(app, match, hero, prompts, mode);
      function resume() {
        live.discardPending();
        menu.close();
      }
      onCleanup(platform.lifecycle.onHide(menu.pause));
      return [
        Show(
          () => match.phase === "menu",
          () => title(app.get(AudioMixer), prompts),
        ),
        Show(
          () => match.phase === "active",
          () => [
            battlefield(app, player, match, hero, prompts, menu, platform),
            menu.wheel(),
            fieldPanel(app, player, match, hero, prompts, menu, portrait),
          ],
        ),
        Show(
          () => match.finished > 18,
          () => results(match, hero, prompts),
        ),
        pauseMenu(app, () => menu.mode().kind === "pause", resume, prompts),
      ];
    },
    { safeArea: false },
  );
  return { unmount, panel: () => mode.peek().kind };
}
