import type { MovieProgress } from "@takten/build/play";
import { wsAuthProtocols } from "@takten/tools-host/wsAuth";
import { Effect, Option, Stream } from "effect";
import { Ndjson } from "effect/encoding";
import { movieEvent, type movieRequest } from "../movieProtocol";
import { runEditorPromise } from "./runtime";

import type { ServiceJsonResponse } from "./servicesState";

type EditorFetch = (path: string, init: RequestInit) => Promise<Response>;

/** Requests to the editor's service besides those of the session. */
export class ServiceClient {
  constructor(
    private readonly token: string,
    // Bind once when the editor connects, before Play installs its game transport.
    private readonly editorFetch: EditorFetch = globalThis.fetch.bind(globalThis),
  ) {}

  /** Builds the `Sec-WebSocket-Protocol` subprotocol pair carrying the bearer token out of the URL. */
  wsProtocols(protocol: string): [string, string] {
    return wsAuthProtocols(protocol, this.token);
  }

  /** Sends an authenticated JSON request and returns `{ ok, status, data, text }` without throwing on 4xx/5xx. */
  async requestJson<T = unknown>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<ServiceJsonResponse<T>> {
    const response = await this.editorFetch(path, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      cache: "no-store",
      ...(signal ? { signal } : {}),
    });
    const text = await response.text();
    let data: T | null = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text) as T;
      } catch {
        data = null;
      }
    }
    return { ok: response.ok, status: response.status, data, text };
  }

  /** Authenticated GET returning parsed JSON; throws with the answer's text unless it succeeds. */
  async get(path: string): Promise<unknown> {
    const response = await this.editorFetch(path, {
      method: "GET",
      headers: { Authorization: `Bearer ${this.token}` },
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`${path}: ${await response.text()}`);
    return response.status === 204 ? null : response.json();
  }

  /** Throws with the answer's text unless it is a success. */
  post(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.send(path, JSON.stringify(body), "application/json", signal);
  }

  /** The same with the bytes of a file. */
  upload(path: string, file: Blob, signal?: AbortSignal): Promise<unknown> {
    return this.send(path, file, "application/octet-stream", signal);
  }

  async lightBake(input: typeof import("../lightBake").lightBakeRequest.Type, signal: AbortSignal) {
    const response = await this.editorFetch("/api/models/lighting", {
      method: "POST",
      headers: { Authorization: "Bearer " + this.token, "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal,
    });
    if (!response.ok) {
      if (response.headers.get("Content-Type")?.includes("application/json")) {
        const problem: { message?: string } = await response.json();
        throw new Error(problem.message ?? response.statusText);
      }
      throw new Error((await response.text()) || response.statusText);
    }
    return response.formData();
  }

  async exportMovie(
    input: typeof movieRequest.Type,
    onProgress: (event: MovieProgress) => void,
    signal: AbortSignal,
  ) {
    const response = await this.postBody(
      "/api/movie",
      JSON.stringify(input),
      "application/json",
      signal,
    );
    const body = response.body;
    if (!body) throw new Error("[movie] missing export response");
    const result = await runEditorPromise(
      Stream.fromReadableStream({ evaluate: () => body, onError: (cause) => cause }).pipe(
        Stream.pipeThroughChannel(
          Ndjson.decodeSchema(movieEvent)<unknown>({ maxLineBytes: 65536 }),
        ),
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event._tag === "Progress") onProgress(event);
          }),
        ),
        Stream.runLast,
      ),
      signal,
    );
    if (Option.isNone(result) || result.value._tag === "Progress") {
      throw new Error("[movie] export closed before completion");
    }
    if (result.value._tag === "Failed") throw new Error(result.value.message);
    return result.value;
  }

  async downloadModel(
    receipt: { path: string; digest: string },
    signal?: AbortSignal,
  ): Promise<Blob> {
    const response = await this.postBody(
      "/api/models/download",
      JSON.stringify({ path: receipt.path, digest: receipt.digest }),
      "application/json",
      signal,
    );
    return response.blob();
  }

  async modelSource(
    input: { model: string; expectedRevision: string },
    signal?: AbortSignal,
  ): Promise<ArrayBuffer> {
    const response = await this.postBody(
      "/api/models/motion/source",
      JSON.stringify(input),
      "application/json",
      signal,
    );
    return response.arrayBuffer();
  }

  private async send(
    path: string,
    body: BodyInit,
    type: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await this.postBody(path, body, type, signal);
    return response.status === 204 ? null : response.json();
  }

  private async postBody(
    path: string,
    body: BodyInit,
    type: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const response = await this.editorFetch(path, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": type },
      body,
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw new Error(`${path}: ${await response.text()}`);
    return response;
  }
}
