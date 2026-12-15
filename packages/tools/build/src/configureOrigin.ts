/** Names joined by dots, e.g. of "nav.clipboard.readText". */
export type Chain = readonly string[];

const CHAIN = String.raw`[\w$]+(?:\??\.[\w$]+)*`;
/** Only such a value, not e.g. the result of a call. */
const VALUE = new RegExp(String.raw`(${CHAIN})\s*(?:[;,)\n]|$)`, "y");

export const chainIn = (text: string): Chain =>
  new RegExp(CHAIN).exec(text)?.[0].split(/\??\./) ?? [];

interface Declaration {
  readonly at: number;
  /** What the name stands for; undefined for a parameter and everything that is no chain. */
  readonly value: Chain | undefined;
}

/** The last place in `code` that gives `name` a value. */
function lastDeclaration(code: string, name: string): Declaration | undefined {
  const own = RegExp.escape(name);
  const valueAt = (at: number): Chain | undefined => {
    VALUE.lastIndex = at;
    const [, value] = VALUE.exec(code) ?? [];
    return value?.split(/\??\./);
  };
  const found: Declaration[] = [];
  for (const { index, 0: text } of code.matchAll(
    new RegExp(String.raw`(?<![\w$.])${own}\s*=(?![=>])\s*`, "g"),
  )) {
    found.push({ at: index, value: valueAt(index + text.length) });
  }
  const bound = new RegExp(String.raw`(?:^|,)\s*(?:([\w$]+)\s*:\s*)?${own}\s*(?:=[^,]*)?(?:,|$)`);
  for (const { index, 0: text, 1: names = "" } of code.matchAll(/\{([^{}]*)\}\s*=(?![=>])\s*/g)) {
    const match = bound.exec(names);
    if (!match) continue;
    const value = valueAt(index + text.length);
    found.push({ at: index, value: value && [...value, match[1] ?? name] });
  }
  const parameter = String.raw`(?<!\b(?:if|for|while|switch)\s?)\([^()]*(?<![\w$.])${own}(?![\w$])[^()]*\)\s*(?:=>|\{)`;
  for (const { index } of code.matchAll(
    new RegExp(String.raw`${parameter}|(?<![\w$.])${own}\s*=>`, "g"),
  )) {
    found.push({ at: index, value: undefined });
  }
  return found.reduce<Declaration | undefined>(
    (last, each) => (last && last.at > each.at ? last : each),
    undefined,
  );
}

/**
 * What a chain at the end of `code` stands for, e.g. "navigator.clipboard.x" for "copy.x" after
 * `const { clipboard: copy } = navigator`. It goes by the text and takes the nearest declaration before, whatever its scope.
 */
export function originOf(code: string, chain: Chain): Chain {
  const [name, ...rest] = chain;
  const declared = name === undefined ? undefined : lastDeclaration(code, name);
  if (!declared?.value) return chain;
  return originOf(code.slice(0, declared.at), [...declared.value, ...rest]);
}
