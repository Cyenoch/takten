import { definePlugin } from "@takten/tools-host/plugins";
import { Effect, Layer } from "effect";

import { EditorServiceKey } from "../editor";
import { t } from "../messages";
import type { NavigationController } from "./controller";

export function isMacNavigationPlatform(): boolean {
  return /Mac|iP(?:hone|ad|od)/.test(globalThis.navigator?.platform ?? "");
}

export function navigationBackShortcut(mac = isMacNavigationPlatform()): string {
  return mac ? "Ctrl+-" : "Alt+ArrowLeft";
}

export function navigationForwardShortcut(mac = isMacNavigationPlatform()): string {
  return mac ? "Ctrl+Shift+-" : "Alt+ArrowRight";
}

/** Registers `navigate.back` and `navigate.forward` first-class editor commands and shortcuts. */
export const createNavigationPlugin = (nav: NavigationController) =>
  definePlugin({
    name: "editor-navigation",
    requires: [EditorServiceKey],
    layer: () =>
      Layer.effectDiscard(
        Effect.gen(function* () {
          const editor = yield* EditorServiceKey;
          const owner = "editor-navigation";
          const mac = isMacNavigationPlatform();
          yield* editor.action(
            {
              id: "navigate.back",
              title: t.navigate.back,
              icon: "back",
              shortcut: navigationBackShortcut(mac),
              blocked: () => (nav.store.state.canGoBack ? null : t.blocked.navigateBack),
              run: () => nav.back(),
            },
            owner,
          );
          yield* editor.action(
            {
              id: "navigate.forward",
              title: t.navigate.forward,
              icon: "forward",
              shortcut: navigationForwardShortcut(mac),
              blocked: () => (nav.store.state.canGoForward ? null : t.blocked.navigateForward),
              run: () => nav.forward(),
            },
            owner,
          );
          if (!mac) {
            yield* editor.action(
              {
                id: "navigate.back.alt",
                title: t.navigate.back,
                shortcut: "Ctrl+Alt+-",
                hidden: true,
                blocked: () => (nav.store.state.canGoBack ? null : t.blocked.navigateBack),
                run: () => nav.back(),
              },
              owner,
            );
            yield* editor.action(
              {
                id: "navigate.forward.alt",
                title: t.navigate.forward,
                shortcut: "Ctrl+Shift+-",
                hidden: true,
                blocked: () => (nav.store.state.canGoForward ? null : t.blocked.navigateForward),
                run: () => nav.forward(),
              },
              owner,
            );
          }
        }),
      ),
  });
