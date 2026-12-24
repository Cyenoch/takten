import { matchLocale } from "@takten/i18n/locales";
import type { StartScreen, StartScreenOptions } from "@takten/platform";
import type { Start, StartConfig } from "./start";

/** Opens the screen in the best language for the player. */
export function openScreen(
  screen: StartScreen,
  { languages, ...colors }: StartConfig,
  preferred: readonly string[],
): Pick<Start, "texts" | "show"> {
  const known = Object.keys(languages);
  const language = matchLocale(preferred, known) ?? (known[0] as string);
  const texts = languages[language] as StartScreenOptions["texts"];
  const show = screen({ ...colors, language, texts });
  show({ status: "loading", progress: 0 });
  return { texts, show };
}
