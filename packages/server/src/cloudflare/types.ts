/**
 * Structural TypeScript interfaces for Cloudflare Workers & Durable Objects bindings.
 *
 * Intentionally avoids importing or referencing `@cloudflare/workers-types` so portable
 * packages remain free of global type pollution while staying 100% structurally assignable
 * to real Wrangler runtime bindings.
 */

export interface CfExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface CfFetcher {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
}

export interface CfDurableObjectId {
  toString(): string;
  equals?(other: CfDurableObjectId): boolean;
  readonly name?: string;
}

export interface CfDurableObjectStub {
  readonly id?: CfDurableObjectId;
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
}

export interface CfDurableObjectNamespace {
  idFromName(name: string): CfDurableObjectId;
  idFromString?(id: string): CfDurableObjectId;
  newUniqueId?(): CfDurableObjectId;
  get(id: CfDurableObjectId): CfDurableObjectStub;
}

export interface CfWebSocket {
  readonly readyState?: number;
  accept?(): void;
  send(message: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  serializeAttachment?(value: unknown): void;
  deserializeAttachment?(): unknown;
  addEventListener?(
    type: string,
    listener: (event: any) => void,
    options?: { readonly once?: boolean },
  ): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
}

export interface CfWebSocketPair {
  readonly 0: CfWebSocket;
  readonly 1: CfWebSocket;
}

export interface CfDurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm?(scheduledTime: number | Date): Promise<void>;
  getAlarm?(): Promise<number | null>;
  deleteAlarm?(): Promise<void>;
}

export interface CfDurableObjectState {
  readonly id: CfDurableObjectId;
  readonly storage?: CfDurableObjectStorage;
  waitUntil?(promise: Promise<unknown>): void;
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
  acceptWebSocket(ws: CfWebSocket, tags?: ReadonlyArray<string>): void;
  getWebSockets(tag?: string): ReadonlyArray<CfWebSocket>;
}

export interface CfDurableObject {
  fetch(request: Request): Response | Promise<Response>;
  webSocketMessage?(ws: CfWebSocket, message: string | ArrayBuffer): void | Promise<void>;
  webSocketClose?(
    ws: CfWebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): void | Promise<void>;
  webSocketError?(ws: CfWebSocket, error: unknown): void | Promise<void>;
  alarm?(): void | Promise<void>;
}

export interface CfD1Meta {
  readonly duration?: number;
  readonly size_after?: number;
  readonly rows_read?: number;
  readonly rows_written?: number;
  readonly last_row_id?: number;
  readonly changed_db?: boolean;
  readonly changes?: number;
}

export interface CfD1Result<T = Record<string, unknown>> {
  readonly results: ReadonlyArray<T>;
  readonly success: boolean;
  readonly error?: string;
  readonly meta?: CfD1Meta;
}

export interface CfD1PreparedStatement {
  bind(...values: ReadonlyArray<unknown>): CfD1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<CfD1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<CfD1Result<T>>;
  raw<T = ReadonlyArray<unknown>>(options?: {
    readonly columnNames?: boolean;
  }): Promise<ReadonlyArray<T>>;
}

export interface CfD1ExecResult {
  readonly count: number;
  readonly duration: number;
}

export interface CfD1Database {
  prepare(query: string): CfD1PreparedStatement;
  batch<T = Record<string, unknown>>(
    statements: ReadonlyArray<CfD1PreparedStatement>,
  ): Promise<ReadonlyArray<CfD1Result<T>>>;
  exec?(query: string): Promise<CfD1ExecResult>;
}

export interface CfR2HttpMetadata {
  readonly contentType?: string;
  readonly contentLanguage?: string;
  readonly contentDisposition?: string;
  readonly contentEncoding?: string;
  readonly cacheControl?: string;
  readonly cacheExpiry?: Date;
}

export interface CfR2Object {
  readonly key: string;
  readonly version?: string;
  readonly size: number;
  readonly etag: string;
  readonly httpEtag?: string;
  readonly uploaded: Date;
  readonly httpMetadata?: CfR2HttpMetadata;
  readonly customMetadata?: Readonly<Record<string, string>>;
}

export interface CfR2ObjectBody extends CfR2Object {
  readonly body?: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

export interface CfR2Objects {
  readonly objects: ReadonlyArray<CfR2Object>;
  readonly truncated: boolean;
  readonly cursor?: string;
  readonly delimitedPrefixes?: ReadonlyArray<string>;
}

export interface CfR2UploadedPart {
  readonly partNumber: number;
  readonly etag: string;
}

export interface CfR2MultipartUpload {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(
    partNumber: number,
    value: ArrayBuffer | ArrayBufferView | string | ReadableStream<Uint8Array>,
  ): Promise<CfR2UploadedPart>;
  abort(): Promise<void>;
  complete(uploadedParts: ReadonlyArray<CfR2UploadedPart>): Promise<CfR2Object>;
}

export interface CfR2PutOptions {
  readonly httpMetadata?: CfR2HttpMetadata;
  readonly customMetadata?: Readonly<Record<string, string>>;
}

export interface CfR2ListOptions {
  readonly limit?: number;
  readonly prefix?: string;
  readonly cursor?: string;
  readonly startAfter?: string;
  readonly delimiter?: string;
}

export interface CfR2Bucket {
  head(key: string): Promise<CfR2Object | null>;
  get(key: string): Promise<CfR2ObjectBody | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string | ReadableStream<Uint8Array> | null,
    options?: CfR2PutOptions,
  ): Promise<CfR2Object | null>;
  delete(keys: string | ReadonlyArray<string>): Promise<void>;
  list(options?: CfR2ListOptions): Promise<CfR2Objects>;
  createMultipartUpload(key: string, options?: CfR2PutOptions): Promise<CfR2MultipartUpload>;
  resumeMultipartUpload(key: string, uploadId: string): CfR2MultipartUpload;
}

export interface CfKVNamespacePutOptions {
  readonly expiration?: number;
  readonly expirationTtl?: number;
  readonly metadata?: unknown;
}

export interface CfKVNamespaceGetOptions {
  readonly type?: "text" | "json" | "arrayBuffer" | "stream";
  readonly cacheTtl?: number;
}

export interface CfKVNamespaceListOptions {
  readonly prefix?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface CfKVNamespaceListResult {
  readonly keys: ReadonlyArray<{
    readonly name: string;
    readonly expiration?: number;
    readonly metadata?: unknown;
  }>;
  readonly list_complete: boolean;
  readonly cursor?: string;
}

export interface CfKVNamespace {
  get(key: string, options?: "text" | CfKVNamespaceGetOptions): Promise<string | null>;
  getWithMetadata<Metadata = unknown>(
    key: string,
    options?: "text" | CfKVNamespaceGetOptions,
  ): Promise<{ readonly value: string | null; readonly metadata: Metadata | null }>;
  put(key: string, value: string, options?: CfKVNamespacePutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list?(options?: CfKVNamespaceListOptions): Promise<CfKVNamespaceListResult>;
}

export interface CfWorkerEnv {
  readonly ASSETS?: CfFetcher;
  readonly [binding: string]: unknown;
}

export interface CfExportedHandler<Env = CfWorkerEnv> {
  fetch(request: Request, env: Env, ctx: CfExecutionContext): Promise<Response>;
}
