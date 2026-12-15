import type { MessageText } from "@takten/i18n";
import { matchesAny } from "@takten/tools-host";

import { charactersToDraw } from "./characters";

/** Patterns of message keys by screen. */
export type Screens = Readonly<Record<string, readonly string[]>>;

/** The characters of each screen's messages, by screen and language. */
export function screenCharacters(
  screens: Screens,
  messages: readonly MessageText[],
): Record<string, Record<string, string>> {
  const locales = [...new Set(messages.map(({ locale }) => locale))];
  const byKey = new Map<string, MessageText[]>();
  for (const message of messages) {
    if (message.key === undefined) continue;
    const texts = byKey.get(message.key);
    if (texts) texts.push(message);
    else byKey.set(message.key, [message]);
  }
  return Object.fromEntries(
    Object.entries(screens).map(([screen, patterns]) => {
      const unused = patterns.filter((p) => ![...byKey.keys()].some((key) => matchesAny([p], key)));
      if (unused.length > 0) {
        throw new Error(`[fonts] screens.${screen}: no message matches "${unused.join('", "')}"`);
      }
      const shown = [...byKey]
        .filter(([key]) => matchesAny(patterns, key))
        .map(([, texts]) => texts);
      const inLocale = (locale: string) =>
        shown.flatMap((texts) => {
          const own = texts.filter((text) => text.locale === locale);
          // Without a translation, the game shows the message in one of the other languages.
          return (own.length > 0 ? own : texts).map(({ text }) => text);
        });
      return [
        screen,
        Object.fromEntries(locales.map((locale) => [locale, charactersToDraw(inLocale(locale))])),
      ];
    }),
  );
}

/** Keys of messages that belong to no screen. */
export function keysWithoutScreen(screens: Screens, messages: readonly MessageText[]): string[] {
  const patterns = Object.values(screens).flat();
  const keys = new Set(messages.flatMap(({ key }) => key ?? []));
  return [...keys].filter((key) => !matchesAny(patterns, key)).sort();
}
