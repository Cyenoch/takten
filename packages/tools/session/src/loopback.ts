import { Schema } from "effect";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

const problem = (text: string): string | undefined => {
  const url = URL.parse(text);
  if (url?.protocol !== "http:") return "expected an http: address";
  if (!LOOPBACK_HOSTS.has(url.hostname)) return "expected this computer";
  // WHATWG URL strips default port 80 for http:, so `!url.port` refuses both omitted ports and `:80`.
  if (!url.port || url.port === "0") return "expected a port";
  if (url.username || url.password || text.includes("@")) {
    return "expected no user name or password";
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    return "expected nothing after the port";
  }
  // Reject raw parser quirks such as trailing `?`/`#`, whitespace, leading-zero ports, or IPv4 shorthand (`127.1`).
  if (text !== url.origin && text !== `${url.origin}/`) {
    return "expected a canonical http://localhost:<port> or http://127.0.0.1:<port> address";
  }
  return undefined;
};

/** The address of a service on this computer, with an explicit non-80 port and nothing after it. Use `loopbackOrigin(url)`. */
export const LoopbackUrl = Schema.String.check(Schema.makeFilter(problem)).pipe(
  Schema.brand("LoopbackUrl"),
);
export type LoopbackUrl = typeof LoopbackUrl.Type;

/** Canonical origin (`http://localhost:<port>` or `http://127.0.0.1:<port>`) of a validated `LoopbackUrl`. */
export const loopbackOrigin = (url: LoopbackUrl): string => new URL(url).origin;
