import { AudioMixer } from "@takten/audio";
import type { App } from "@takten/core";
import { LiveInput } from "@takten/input";
import type { PlatformApi } from "@takten/platform";
import { Show, UiApi, onCleanup, poll, pollStore, signal } from "@takten/ui";
import { fieldPanel } from "./backpack";
import { battlefield } from "./battlefield";
import { pauseMenu, results, title, type Prompts } from "./menus";
import { bindRadarContext } from "./radar";
import { Round, Soldier, relayEntity } from "./state";
import { combatMenus, type Panel } from "./wheel";

export function hud(app: App, platform: PlatformApi, portrait: number) {
  const ui = app.get(UiApi);
  const live = app.get(LiveInput);
  const player = relayEntity(app.world, "player");
  const zh = signal(platform.languages[0]?.startsWith("zh") ?? false);
  const touchScreen = platform.input.getCapabilities?.().hasTouch === true;
  const mode = signal<Panel>({ kind: "play" });
  const unmount = ui.mount(
    () => {
      const activeDevice = signal(live.activeDevice());
      onCleanup(
        live.onActiveDevice((seat, next) => {
          if (seat === 0) activeDevice.set(next);
        }),
      );
      onCleanup(bindRadarContext(app, player));
      const prompts: Prompts = {
        label: (en, cn) => (zh() ? cn : en),
        touch: () => activeDevice()?.kind === "touch" || (!activeDevice() && touchScreen),
        pad: () => activeDevice()?.kind === "gamepad",
        padFamily: () => {
          const dev = activeDevice();
          return dev?.kind === "gamepad" ? dev.family : "xbox";
        },
        reduced: poll(() => platform.getDisplay?.().reducedMotion ?? false),
        toggleLanguage: () => zh.update((v) => !v),
      };
      const match = pollStore(() => app.world.get(app.world.query(Round).first(), Round));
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
