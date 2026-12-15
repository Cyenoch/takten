export type PluralCategory = "zero" | "one" | "two" | "few" | "many" | "other";

export interface NumberStyle {
  /** Digits after the decimal point. Default 0 to 3, and none for percentages. */
  readonly minDecimals?: number;
  readonly maxDecimals?: number;
  /** 0.25 is written as 25%. */
  readonly percent?: boolean;
  /** Thousands separators. Default true. */
  readonly grouping?: boolean;
}

export interface DateStyle {
  /** Default: medium, or no date if `time` is set. */
  readonly date?: "short" | "medium" | "long";
  readonly time?: "short" | "medium";
  /** In UTC instead of the player's time zone. */
  readonly utc?: boolean;
}

/** Picks the plural branch for a number. */
export type PluralRule = (n: number) => PluralCategory;

export interface Formats {
  number(value: number, style?: NumberStyle): string;
  /** `value` is a Date or milliseconds since 1970. */
  date(value: Date | number, style?: DateStyle): string;
  plural(n: number): PluralCategory;
}

/** Some mini-game hosts have no `Intl`, or a stub without most of its constructors. */
function intl<K extends "NumberFormat" | "DateTimeFormat" | "PluralRules">(
  name: K,
): (typeof Intl)[K] | undefined {
  if (typeof Intl === "undefined") return undefined;
  return typeof Intl[name] === "function" ? Intl[name] : undefined;
}

const always: PluralRule = () => "other";
const oneIsSingular: PluralRule = (n) => (n === 1 || n === -1 ? "one" : "other");
const BUILT_IN_PLURALS: ReadonlyMap<string, PluralRule> = new Map([
  ...["zh", "ja", "ko", "vi", "th", "id", "ms"].map((l) => [l, always] as const),
  ...["en", "de", "nl", "sv", "no", "nb", "fi", "et", "el", "hu", "tr", "bg"].map(
    (l) => [l, oneIsSingular] as const,
  ),
]);

const languageOf = (locale: string): string => locale.split("-")[0] as string;

/** Without `Intl`: `-1,234.5` in every language. */
function plainNumber(value: number, min: number, max: number, grouping: boolean): string {
  if (!Number.isFinite(value)) return Number.isNaN(value) ? "NaN" : value > 0 ? "∞" : "-∞";
  const [whole = "", decimals = ""] = Math.abs(value).toFixed(max).split(".");
  let kept = decimals;
  while (kept.length > min && kept.endsWith("0")) kept = kept.slice(0, -1);
  const grouped = grouping ? whole.replace(/\B(?=(\d{3})+$)/g, ",") : whole;
  return `${value < 0 ? "-" : ""}${grouped}${kept && `.${kept}`}`;
}

const two = (n: number): string => String(n).padStart(2, "0");

/** Without `Intl`: `2026-12-02 14:05` in every language. */
function plainDate(value: Date, { date, time, utc }: DateStyle): string {
  // Shifted so that the UTC fields read as local time.
  const d = utc ? value : new Date(value.getTime() - value.getTimezoneOffset() * 60_000);
  const parts: string[] = [];
  if (date) parts.push(`${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`);
  if (time) {
    const seconds = time === "medium" ? `:${two(d.getUTCSeconds())}` : "";
    parts.push(`${two(d.getUTCHours())}:${two(d.getUTCMinutes())}${seconds}`);
  }
  return parts.join(" ");
}

/** Formatting in one locale; `plurals` are the game's own rules, by locale or language. */
export function createFormats(
  locale: string,
  plurals: Readonly<Record<string, PluralRule>> = {},
): Formats {
  // Creating Intl objects is slow, and a HUD formats every frame.
  const numbers = new Map<string, Intl.NumberFormat>();
  const dates = new Map<string, Intl.DateTimeFormat>();
  let rule: PluralRule | undefined;

  const findRule = (): PluralRule => {
    const own = plurals[locale] ?? plurals[languageOf(locale)];
    if (own) return own;
    const PluralRules = intl("PluralRules");
    if (PluralRules) {
      const rules = new PluralRules(locale);
      return (n) => rules.select(n);
    }
    const builtIn = BUILT_IN_PLURALS.get(languageOf(locale));
    if (builtIn) return builtIn;
    throw new Error(
      `[i18n] this host has no Intl.PluralRules and there is no built-in plural rule for "${locale}"; pass one in "plurals"`,
    );
  };

  return {
    number(value, { minDecimals = 0, maxDecimals, percent = false, grouping = true } = {}) {
      const max = maxDecimals ?? Math.max(minDecimals, percent ? 0 : 3);
      const NumberFormat = intl("NumberFormat");
      if (!NumberFormat) {
        const text = plainNumber(percent ? value * 100 : value, minDecimals, max, grouping);
        return percent ? `${text}%` : text;
      }
      const key = `${minDecimals},${max},${percent},${grouping}`;
      let format = numbers.get(key);
      if (!format) {
        format = new NumberFormat(locale, {
          style: percent ? "percent" : "decimal",
          minimumFractionDigits: minDecimals,
          maximumFractionDigits: max,
          useGrouping: grouping,
        });
        numbers.set(key, format);
      }
      return format.format(value);
    },
    date(value, { date, time, utc = false } = {}) {
      const style: DateStyle = { date: date ?? (time ? undefined : "medium"), time, utc };
      const when = typeof value === "number" ? new Date(value) : value;
      if (Number.isNaN(when.getTime())) throw new Error("[i18n] cannot format an invalid date");
      const DateTimeFormat = intl("DateTimeFormat");
      if (!DateTimeFormat) return plainDate(when, style);
      const key = `${style.date},${time},${utc}`;
      let format = dates.get(key);
      if (!format) {
        format = new DateTimeFormat(locale, {
          dateStyle: style.date,
          timeStyle: time,
          timeZone: utc ? "UTC" : undefined,
        });
        dates.set(key, format);
      }
      return format.format(when);
    },
    plural: (n) => (rule ??= findRule())(n),
  };
}
