import type { CloudCopy, CloudTransport } from "@takten/save";
import { Duration, Effect, Schema } from "effect";

import {
  CopyResponseSchema,
  ErrorBodySchema,
  LoginResponseSchema,
  SlotsResponseSchema,
  WriteResponseSchema,
} from "./schemas";

export interface HttpRequest {
  readonly method: "GET" | "POST" | "PUT";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface HttpAnswer {
  readonly status: number;
  readonly text: string;
}

/** Mini games pass one over `wx.request` or `tt.request`. Fails if the server was not reached. */
export type Send = (request: HttpRequest) => Effect.Effect<HttpAnswer, unknown>;

const TIMEOUT = Duration.seconds(15);

const sendWithFetch: Send = ({ url, ...request }) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { ...request, signal });
      return { status: response.status, text: await response.text() };
    },
    catch: (cause) => cause,
  });

/** Enforces the 15 s request budget for every `Send` adapter (both default `fetch` and custom mini-game adapters). */
const dispatch = (send: Send, request: HttpRequest) => send(request).pipe(Effect.timeout(TIMEOUT));

/** The server answered, but not with what was asked for. With status 401 the player has to sign in again. */
export class SaveServerError extends Schema.TaggedError<SaveServerError>()("SaveServerError", {
  status: Schema.Number,
  detail: Schema.String,
}) {
  override get message(): string {
    return `[save-server:${this.status}] ${this.detail}`;
  }
}

const decodeError = Schema.decodeUnknownOption(ErrorBodySchema);

function decodeAnswer<S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  { status, text }: HttpAnswer,
): Effect.Effect<S["Type"], SaveServerError> {
  return Effect.suspend(() => {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return Effect.fail(new SaveServerError({ status, detail: "the answer is not JSON" }));
    }
    if (status !== 200) {
      const parsed = decodeError(body);
      const detail =
        parsed._tag === "Some" ? parsed.value.error : String((body as { error?: unknown })?.error);
      return Effect.fail(new SaveServerError({ status, detail }));
    }
    const decoded = Schema.decodeUnknownOption(schema)(body);
    if (decoded._tag === "None") {
      return Effect.fail(
        new SaveServerError({
          status: 200,
          detail: "the answer does not match the expected schema",
        }),
      );
    }
    return Effect.succeed(decoded.value);
  });
}

export interface SaveSession {
  /** Names the store: `openSaves(platform, player, …)`. */
  readonly player: string;
  /** Proves who is asking. Keep it like a password; it runs out after a while. */
  readonly token: string;
}

/** `url`: where the server is mounted, e.g. `https://example.com/cloud`. `code`: from `Login` of the host app. */
export const signIn = Effect.fn("SaveServerClient.signIn")(function* (
  url: string,
  code: string,
  send: Send = sendWithFetch,
): Effect.fn.Return<SaveSession, unknown> {
  const headers = { "Content-Type": "text/plain" };
  const answer = yield* dispatch(send, {
    method: "POST",
    url: `${url}/login`,
    headers,
    body: code,
  });
  return yield* decodeAnswer(LoginResponseSchema, answer);
});

/** For `openCloud`, together with a store of the player who signed in. */
export function saveServerTransport(
  url: string,
  { token }: SaveSession,
  send: Send = sendWithFetch,
): CloudTransport {
  const headers = { Authorization: `Bearer ${token}` };
  // Not URLSearchParams, which mini games do not have.
  const at = (path: string, names: Readonly<Record<string, string>>) =>
    `${url}/${path}?${Object.entries(names)
      .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
      .join("&")}`;

  return {
    list: (kind) =>
      Effect.gen(function* () {
        const answer = yield* dispatch(send, {
          method: "GET",
          url: at("saves", { kind }),
          headers,
        });
        const { slots } = yield* decodeAnswer(SlotsResponseSchema, answer);
        return [...slots];
      }),
    read: (kind, slot): Effect.Effect<CloudCopy | undefined, unknown> =>
      Effect.gen(function* () {
        const answer = yield* dispatch(send, {
          method: "GET",
          url: at("save", { kind, slot }),
          headers,
        });
        const { copy } = yield* decodeAnswer(CopyResponseSchema, answer);
        // Only a clear `null` ("there is none") may look like an empty cloud.
        return copy === null ? undefined : copy;
      }),
    write: (kind, slot, text, expected) =>
      Effect.gen(function* () {
        const target = at("save", { kind, slot, ...(expected !== undefined && { expected }) });
        const answer = yield* dispatch(send, {
          method: "PUT",
          url: target,
          headers: { ...headers, "Content-Type": "text/plain" },
          body: text,
        });
        if (answer.status === 409) return undefined;
        const { revision } = yield* decodeAnswer(WriteResponseSchema, answer);
        return revision;
      }),
  };
}
