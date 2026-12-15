/** Chinese is written in two scripts, and a reader of one prefers it from another region over the other script. */
function scriptOf(locale: string): string {
  if (!/^zh\b/i.test(locale)) return "";
  return /\b(hant|tw|hk|mo)\b/i.test(locale) ? "hant" : "hans";
}

const languageOf = (locale: string): string => (locale.split("-")[0] as string).toLowerCase();

/**
 * The first of the player's languages the game has, best match first: the same locale, the same language and script,
 * the same language. Takes `zh_CN` (WeChat) as well as `zh-CN`.
 */
export function matchLocale<L extends string>(
  preferred: readonly string[],
  available: readonly L[],
): L | undefined {
  for (const wanted of preferred.map((l) => l.replaceAll("_", "-"))) {
    const sameLanguage = available.filter((l) => languageOf(l) === languageOf(wanted));
    const found =
      sameLanguage.find((l) => l.toLowerCase() === wanted.toLowerCase()) ??
      sameLanguage.find((l) => scriptOf(l) === scriptOf(wanted)) ??
      sameLanguage[0];
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Where to look for a message, in order: the locale, its `fallbacks` (or else its language without region), theirs in
 * turn. The source language is not included; it always comes last and has every message.
 */
export function fallbackChain(
  locale: string,
  available: readonly string[],
  fallbacks: Readonly<Record<string, readonly string[] | undefined>>,
  source: string,
): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  /** True when the source language was reached, which ends the search. */
  const visit = (l: string): boolean => {
    if (l === source) return true;
    if (seen.has(l)) return false;
    seen.add(l);
    if (available.includes(l)) chain.push(l);
    const region = l.lastIndexOf("-");
    return (fallbacks[l] ?? (region > 0 ? [l.slice(0, region)] : [])).some(visit);
  };
  visit(locale);
  return chain;
}
