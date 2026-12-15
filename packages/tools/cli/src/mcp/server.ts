import { rejectBareEmptyStruct } from "@takten/commands";
import {
  Cause,
  Effect,
  JsonSchema,
  Layer,
  PlatformError,
  Result,
  Schema,
  Semaphore,
  Sink,
  Stdio,
  Stream,
} from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";

/** Protocol revisions supported over stdio, newest first. */
const PROTOCOLS = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2024_11_05,
] as const;

export type Content =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: Uint8Array; readonly mimeType: string };

export const text = (value: string): Content[] => [{ type: "text", text: value }];
export const json = (value: unknown): Content[] => text(JSON.stringify(value));
export const png = (bytes: Uint8Array): Content[] => [
  { type: "image", data: bytes, mimeType: "image/png" },
];

export type McpToolResult =
  Promise<readonly Content[]> | Effect.Effect<readonly Content[], unknown>;

export type McpListResult =
  Promise<readonly ListedTool[]> | Effect.Effect<readonly ListedTool[], unknown>;

export interface McpTool {
  readonly name: string;
  readonly description: string;
  /** Checks what a call brings, before `run` gets it. */
  readonly input: Schema.Decoder<unknown>;
  run(input: unknown): McpToolResult;
}

/** A tool as `tools/list` tells it. */
export interface ListedTool {
  readonly name: string;
  readonly description: string;
  /** JSON Schema. */
  readonly inputSchema: object;
}

/** With everything that `input` checks. */
export const listed = ({ name, description, input }: McpTool): ListedTool => {
  const doc = Schema.toJsonSchemaDocument(input, { onExcessProperty: "error" });
  return {
    name,
    description,
    inputSchema: {
      $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12,
      ...doc.schema,
      ...(Object.keys(doc.definitions).length > 0 ? { $defs: doc.definitions } : {}),
    },
  };
};

/** `run` gets the input after `input` has checked it. */
export function defineTool<S extends Schema.Decoder<unknown>>(
  name: string,
  description: string,
  input: S,
  run: (input: S["Type"]) => McpToolResult,
): McpTool {
  rejectBareEmptyStruct(`[mcp] ${name}`, input);
  return { name, description, input, run: (value) => run(value as S["Type"]) };
}

const decodeTool = Schema.decodeUnknownEffect(McpSchema.Tool);

function toContentBlocks(blocks: readonly Content[]): McpSchema.ContentBlock[] {
  return blocks.map((block) =>
    block.type === "text"
      ? McpSchema.TextContent.make({ text: block.text })
      : McpSchema.ImageContent.make({ data: block.data, mimeType: block.mimeType }),
  );
}

const failedToolResult = (message: string) =>
  new McpSchema.CallToolResult({
    content: [McpSchema.TextContent.make({ text: message })],
    isError: true,
  });

function makeStdioLayer(
  input: ReadableStream<Uint8Array>,
  print: (line: string) => void,
): Layer.Layer<Stdio.Stdio> {
  return Layer.succeed(
    Stdio.Stdio,
    Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.fromReadableStream({
        evaluate: () => input,
        onError: (cause) =>
          PlatformError.systemError({
            _tag: "Unknown",
            module: "Stream",
            method: "read",
            description: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      }),
      stdout: () => {
        const decoder = new TextDecoder();
        let rest = "";
        return Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => {
            const chunkText =
              typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
            const lines = (rest + chunkText).split("\n");
            rest = lines.pop() ?? "";
            for (const line of lines) {
              if (line.length > 0) print(line);
            }
          }),
        );
      },
      stderr: () => Sink.drain,
    }),
  );
}

const toEffect = <A>(value: Promise<A> | Effect.Effect<A, unknown>): Effect.Effect<A, unknown> =>
  Effect.isEffect(value) ? value : Effect.tryPromise({ try: () => value, catch: (error) => error });

/**
 * Runs an Effect `McpServer` over newline-delimited JSON-RPC stdio until `input` ends and pending replies drain.
 * `list` is evaluated on every `tools/list`; each emission of `changes` pushes `notifications/tools/list_changed`.
 */
export function serveMcpEffect(
  tools: readonly McpTool[],
  list: () => McpListResult,
  input: ReadableStream<Uint8Array>,
  print: (line: string) => void,
  changes: Stream.Stream<void> = Stream.empty,
): Effect.Effect<never, Cause.IllegalArgumentError> {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  // Tools change files and reload plugins, so they run one after the other; listing them opens the project too.
  const turn = Semaphore.makeUnsafe(1);

  // Per MCP spec, `tools/call` `arguments` must be a JSON object (non-object shapes are rejected with -32602
  // before reaching the tool source). Waiting for `turn` stays interruptible, while an already-running tool
  // finishes uninterruptibly so cancellation or stdin EOF cannot overlap mutations or exit before cleanup.
  const call = Effect.fnUntraced(function* (
    name: string,
    payload: Readonly<Record<string, unknown>>,
  ): Effect.fn.Return<McpSchema.CallToolResult, Cause.NoSuchElementError> {
    const tool = byName.get(name);
    if (!tool) return yield* new Cause.NoSuchElementError(`there is no tool "${name}"`);
    return yield* turn.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          // The agent can act on invalid arguments or tool failures, so return them as tool results, not protocol errors.
          const decoded = Schema.decodeUnknownResult(tool.input)(payload, {
            errors: "all",
            onExcessProperty: "error",
          });
          if (Result.isFailure(decoded)) return failedToolResult(decoded.failure.message);
          const executed = yield* Effect.result(
            Effect.suspend(() => toEffect(tool.run(decoded.success))).pipe(
              Effect.mapError((error) => (error instanceof Error ? error.message : String(error))),
            ),
          );
          if (Result.isFailure(executed)) return failedToolResult(executed.failure);
          return new McpSchema.CallToolResult({ content: toContentBlocks(executed.success) });
        }),
      ),
    );
  });

  const listTools: Effect.Effect<
    ReadonlyArray<McpSchema.Tool>,
    McpSchema.InternalError
  > = turn.withPermits(1)(
    Effect.uninterruptible(
      Effect.gen(function* () {
        const items = yield* Effect.suspend(() => toEffect(list())).pipe(
          Effect.mapError(
            (error) =>
              new McpSchema.InternalError({
                message: error instanceof Error ? error.message : String(error),
              }),
          ),
        );
        return yield* Effect.forEach(items, (item) =>
          decodeTool(item).pipe(
            Effect.mapError((error) => new McpSchema.InternalError({ message: error.message })),
          ),
        );
      }),
    ),
  );

  const registrations = Layer.merge(
    McpServer.toolSource({
      owns: (name) => byName.has(name),
      list: listTools,
      call,
    }),
    Layer.effectDiscard(
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        yield* changes.pipe(
          Stream.runForEach(() => mcp.notifications["notifications/tools/list_changed"]({})),
          Effect.forkScoped,
        );
      }),
    ),
  );

  const serverLayer = McpServer.layerStdio({
    name: "takten",
    version: "0.1.0",
    protocols: PROTOCOLS,
    registrations,
  }).pipe(Layer.provide(makeStdioLayer(input, print)));

  return Layer.launch(serverLayer);
}
