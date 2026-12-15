/**
 * RFC 3986 percent-encoding without relying on Web `URL` or `URLSearchParams`
 * so `@takten/api-client` runs identically in browsers, Bun, WeChat, and Douyin mini games.
 */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function findClosingParen(path: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < path.length; i++) {
    const ch = path[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return path.length - 1;
}

/** Joins `baseUrl` and a path template after substituting declared `:param` placeholders with RFC 3986 encoding. */
export function buildUrl(
  baseUrl: string,
  pathTemplate: string,
  params: Readonly<Record<string, unknown>> | undefined,
  query: Readonly<Record<string, unknown>> | undefined,
  declaredParamNames?: ReadonlySet<string>,
): string {
  const path = substitutePathParams(pathTemplate, params, declaredParamNames);
  const trimmedBase = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const qs = encodeQuery(query);
  return `${trimmedBase}${normalizedPath}${qs}`;
}

/**
 * Substitutes `:name`, `:name?`, `:name(regex)`, and suffixed segments such as `/:id.json`
 * matching Effect 4.2 `HttpApi` path grammar, while rejecting dot-segments (`.` / `..`) that
 * standard URL parsers would normalize into a different route.
 */
export function substitutePathParams(
  template: string,
  params: Readonly<Record<string, unknown>> | undefined,
  declaredParamNames?: ReadonlySet<string>,
): string {
  if (!template.includes(":")) return template;

  const pattern = /::|:(\w+)/g;
  let out = "";
  let last = 0;

  for (let match = pattern.exec(template); match !== null; match = pattern.exec(template)) {
    const name = match[1];
    if (name === undefined) {
      // Escaped literal "::" -> single ":"
      out += template.slice(last, match.index) + ":";
      last = pattern.lastIndex;
      continue;
    }
    if (declaredParamNames !== undefined && !declaredParamNames.has(name)) {
      continue;
    }

    let end = pattern.lastIndex;
    if (template[end] === "(") {
      end = findClosingParen(template, end) + 1;
    }
    const optional = template[end] === "?";
    if (optional) end += 1;

    const rawValue = params?.[name];
    let start = match.index;
    let encoded: string | undefined;
    if (rawValue === undefined || rawValue === null) {
      if (!optional) {
        throw new Error(`Missing required path parameter "${name}" for route "${template}"`);
      }
      if (template[start - 1] === "/") start -= 1;
    } else {
      const asString = String(rawValue);
      if (asString === "." || asString === "..") {
        throw new Error(
          `Path parameter "${name}" cannot be a dot segment ("${asString}") for route "${template}"`,
        );
      }
      encoded = encodeRfc3986(asString);
    }

    out += template.slice(last, start) + (encoded ?? "");
    pattern.lastIndex = end;
    last = end;
  }

  const result = out + template.slice(last) || "/";

  // Reject any resulting bare dot-segment (e.g. from `/:a.` with `a="."` or `/:a:b` with `"."` + `"."`).
  for (const segment of result.split("/")) {
    if (segment === "." || segment === "..") {
      throw new Error(
        `Resolved path "${result}" contains disallowed dot segment "${segment}" for route "${template}"`,
      );
    }
  }

  return result;
}

/**
 * Encodes a plain record as a query string (`?a=1&tag=x&tag=y`), skipping `undefined` values
 * and encoding array values as repeated keys to match `HttpRouter` parsing.
 */
export function encodeQuery(query: Readonly<Record<string, unknown>> | undefined): string {
  if (!query) return "";
  const parts: string[] = [];
  for (const key of Object.keys(query)) {
    const raw = query[key];
    if (raw === undefined) continue;
    const encodedKey = encodeRfc3986(key);
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item === undefined) continue;
        parts.push(`${encodedKey}=${encodeRfc3986(String(item))}`);
      }
    } else {
      parts.push(`${encodedKey}=${encodeRfc3986(String(raw))}`);
    }
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}
