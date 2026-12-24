import { Config, Effect, Option, Redacted, Result, Schema } from "effect";
import { type RoomManifest, validOrigin } from "@takten/api-client/rooms";
import { Host } from "effect/net";
import type { RoomLoadFailure } from "./errors";

export class RoomServerError extends Schema.TaggedError<RoomServerError>()("RoomServerFailure", {
  stage: Schema.Literals([
    "config",
    "migration",
    "preflight",
    "directory",
    "listen",
    "ipc",
    "drain",
    "settle",
  ]),
  detail: Schema.String,
}) {
  override get message() {
    return "[server/" + this.stage + "] " + this.detail;
  }
}
export type RoomServerFailure = RoomServerError | RoomLoadFailure;
const invalid = (detail: string) => new RoomServerError({ stage: "config", detail });
const MIN_SECRET_BYTES = 32;
const MIN_DISTINCT_CHARS = 8;
const PLACEHOLDER_SECRET_RE =
  /(?:change[-_]?me|replace[-_]?with|replace[-_]?me|your[-_]?secret|placeholder|example|dev[-_]?secret|default[-_]?secret|takten-fullstack-rpc)/i;

function hasPredictableSecretPattern(secret: string): boolean {
  const counts = new Map<string, number>();
  for (const ch of secret) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  if (counts.size < MIN_DISTINCT_CHARS) return true;
  for (const count of counts.values()) {
    if (count * 3 > secret.length) return true;
  }

  // Reject global cyclic repetition of any short/medium period (including 1..8+ char repeats such as `"abcdefgh".repeat(4)`).
  const maxPeriod = Math.floor(secret.length / 2);
  for (let period = 1; period <= maxPeriod; period++) {
    let periodic = true;
    for (let i = period; i < secret.length; i++) {
      if (secret[i] !== secret[i % period]) {
        periodic = false;
        break;
      }
    }
    if (periodic) return true;
  }

  // Reject contiguous repeated blocks covering at least half of the secret.
  const halfLen = Math.ceil(secret.length / 2);
  for (let unit = 1; unit <= 16; unit++) {
    for (let start = 0; start + unit * 2 <= secret.length; start++) {
      const chunk = secret.slice(start, start + unit);
      let end = start + unit;
      while (end + unit <= secret.length && secret.slice(end, end + unit) === chunk) {
        end += unit;
      }
      if (end - start >= halfLen && end - start >= unit * 2) return true;
    }
  }

  // Reject monotonic sequential runs (e.g. `abcdefghijklmnopqrstuvwxyz012345`).
  let adjacentSteps = 0;
  for (let i = 1; i < secret.length; i++) {
    const delta = secret.charCodeAt(i) - secret.charCodeAt(i - 1);
    if (delta >= -1 && delta <= 1) adjacentSteps++;
  }
  return adjacentSteps * 4 >= (secret.length - 1) * 3;
}

export function validateSigningSecret(field: string, raw: string | Redacted.Redacted<string>) {
  const secret = (Redacted.isRedacted(raw) ? Redacted.value(raw) : raw).trim();
  return Buffer.byteLength(secret) < MIN_SECRET_BYTES ||
    secret.length > 4096 ||
    PLACEHOLDER_SECRET_RE.test(secret) ||
    hasPredictableSecretPattern(secret)
    ? Effect.fail(invalid(field + " requires a high-entropy signing secret of at least 32 bytes"))
    : Effect.succeed(Redacted.make(secret));
}

export const loopback = (host: string) => ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);
export function validateListen(hostname: string, port: number) {
  if (
    !hostname ||
    hostname === "." ||
    hostname.includes("%") ||
    Result.isFailure(Host.hostFromString(hostname))
  )
    return Effect.fail(invalid("HOST"));
  if (!Number.isInteger(port) || port < 0 || port > 65535 || (!port && !loopback(hostname)))
    return Effect.fail(invalid("PORT"));
  return Effect.succeed({ hostname, port });
}

export const roomListenerConfig = Effect.fn("RoomServer.listener")(function* (
  options: {
    hostname?: string;
    port?: number;
    ticketSecret?: string | Redacted.Redacted<string>;
  } = {},
) {
  const hostname =
    options.hostname ??
    (yield* Config.String("HOST").pipe(
      Config.withDefault("127.0.0.1"),
      Effect.mapError(() => invalid("HOST")),
    ));
  const port =
    options.port ??
    (yield* Config.Int("PORT").pipe(
      Config.withDefault(3200),
      Effect.mapError(() => invalid("PORT")),
    ));
  const listen = yield* validateListen(hostname, port);
  const raw =
    options.ticketSecret ??
    (yield* Config.Redacted("TICKET_SECRET").pipe(Effect.mapError(() => invalid("TICKET_SECRET"))));
  const ticketSecret = yield* validateSigningSecret("TICKET_SECRET", raw);
  return { listen, ticketSecret };
});

function provider(
  name: string,
  id: Option.Option<string>,
  secret: Option.Option<Redacted.Redacted<string>>,
) {
  if (
    (Option.isNone(id) && Option.isNone(secret)) ||
    (Option.isSome(id) &&
      Option.isSome(secret) &&
      id.value === "" &&
      Redacted.value(secret.value) === "")
  )
    return Effect.succeed(undefined);
  if (Option.isNone(id) || !id.value.trim()) return Effect.fail(invalid(name + "_APP_ID"));
  if (Option.isNone(secret) || !Redacted.value(secret.value).trim())
    return Effect.fail(invalid(name + "_APP_SECRET"));
  return Effect.succeed({ appId: id.value, appSecret: secret.value });
}

/** Keep this a function declaration so starter bundles erase all regional credential reads. */
export function regionalConfig(manifest: RoomManifest) {
  return Effect.gen(function* () {
    const { listen, ticketSecret } = yield* roomListenerConfig();
    const development =
      !!process.send &&
      loopback(listen.hostname) &&
      listen.port === 0 &&
      process.env.TAKTEN_DEV === "1" &&
      !!process.env.TAKTEN_DEV_GENERATION;
    const first = manifest.regions[0];
    if (!first) return yield* invalid("REGION");
    const selected = development
      ? first.region
      : yield* Config.String("REGION").pipe(Effect.mapError(() => invalid("REGION")));
    const region = manifest.regions.find((r) => r.region === selected);
    if (!region) return yield* invalid("REGION");
    const apiOrigin = development
      ? region.apiOrigin
      : yield* Config.String("API_ORIGIN").pipe(Effect.mapError(() => invalid("API_ORIGIN")));
    if (apiOrigin !== region.apiOrigin || !validOrigin(apiOrigin, "https"))
      return yield* invalid("API_ORIGIN");
    const roomOrigin = development
      ? region.allowedRoomOrigins[0]
      : yield* Config.String("ROOM_ORIGIN").pipe(Effect.mapError(() => invalid("ROOM_ORIGIN")));
    if (!region.allowedRoomOrigins.includes(roomOrigin) || !validOrigin(roomOrigin, "wss"))
      return yield* invalid("ROOM_ORIGIN");
    const clientOrigin = development
      ? apiOrigin
      : yield* Config.String("CLIENT_ORIGIN").pipe(Effect.mapError(() => invalid("CLIENT_ORIGIN")));
    if (!validOrigin(clientOrigin, "https")) return yield* invalid("CLIENT_ORIGIN");
    const rawAccess = Config.Redacted("ACCESS_TOKEN_SECRET");
    const secret = yield* validateSigningSecret(
      "ACCESS_TOKEN_SECRET",
      yield* (
        development
          ? rawAccess.pipe(Config.withDefault(Redacted.make(crypto.randomUUID())))
          : rawAccess
      ).pipe(Effect.mapError(() => invalid("ACCESS_TOKEN_SECRET"))),
    );
    if (Redacted.value(secret) === Redacted.value(ticketSecret))
      return yield* invalid("ACCESS_TOKEN_SECRET must differ from TICKET_SECRET");
    const key = Config.String("ACCESS_KEY_ID");
    const kid = yield* (development ? key.pipe(Config.withDefault("dev")) : key).pipe(
      Effect.mapError(() => invalid("ACCESS_KEY_ID")),
    );
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(kid)) return yield* invalid("ACCESS_KEY_ID");
    const allowGuest = yield* Config.Boolean("ALLOW_GUEST").pipe(
      Config.withDefault(development),
      Effect.mapError(() => invalid("ALLOW_GUEST")),
    );
    const pairs = yield* Config.all({
      wechatId: Config.option(Config.String("WECHAT_APP_ID")),
      wechatSecret: Config.option(Config.Redacted("WECHAT_APP_SECRET")),
      douyinId: Config.option(Config.String("DOUYIN_APP_ID")),
      douyinSecret: Config.option(Config.Redacted("DOUYIN_APP_SECRET")),
    }).pipe(Effect.mapError(() => invalid("provider configuration")));
    const wechat = yield* provider("WECHAT", pairs.wechatId, pairs.wechatSecret);
    const douyin = yield* provider("DOUYIN", pairs.douyinId, pairs.douyinSecret);
    if (!allowGuest && !wechat && !douyin)
      return yield* invalid("ALLOW_GUEST or a login provider is required");
    return {
      listen,
      ticketSecret,
      region,
      clientOrigin,
      roomOrigin,
      development,
      signingKeys: [{ kid, secret }],
      auth: { allowGuest, wechat, douyin },
    };
  });
}
