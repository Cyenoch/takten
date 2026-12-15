import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Result, Schema } from "effect";

import {
  CloseProjectParamsSchema,
  CONTENT_MAPPER_DIAGNOSTIC_SOURCE,
  InitializeParamsSchema,
  JsonRpcRequestSchema,
  OpenProjectParamsSchema,
  parseStaticTableSchemas,
  transformContentFile,
  TransformParamsSchema,
  type InitializeResult,
  type OpenProjectResult,
  type StaticTableSchema,
  type TransformResult,
} from "./protocol";
import {
  createContainedModuleResolver,
  isPathInsideDir,
  readProjectContentLayout,
  safeRealpath,
} from "./controlledConfig";

export interface MapperProjectEntry {
  readonly projectHandle: string;
  readonly configFileName: string;
  readonly projectRoot: string;
  readonly configIdentity: string;
  readonly watchedFiles: readonly string[];
  readonly tableSchemas: ReadonlyMap<string, StaticTableSchema>;
}

export interface MapperServerState {
  readonly projects: Map<string, MapperProjectEntry>;
}

export function createMapperServerState(): MapperServerState {
  return { projects: new Map() };
}

function projectRootFromConfig(configFileName: string): string {
  if (configFileName === "") return process.cwd();
  const dir = dirname(configFileName);
  return dir.endsWith("/.takten") || dir.endsWith("\\.takten") ? dirname(dir) : dir;
}

function computeConfigIdentity(projectRoot: string, watchedFiles: readonly string[]): string {
  const hash = createHash("sha256");
  hash.update("engine-content-mapper-v2\0");
  hash.update(projectRoot);
  for (const file of watchedFiles) {
    hash.update("\0");
    hash.update(file);
    hash.update("\0");
    if (existsSync(file)) {
      try {
        hash.update(readFileSync(file));
      } catch {
        hash.update("<unreadable>");
      }
    } else {
      hash.update("<missing>");
    }
  }
  return hash.digest("hex");
}

function loadStaticTableSchemas(
  tablesFile: string,
  realRoot: string,
): {
  readonly schemas: ReadonlyMap<string, StaticTableSchema>;
  readonly importedRealFiles: readonly string[];
} {
  if (!existsSync(tablesFile)) return { schemas: new Map(), importedRealFiles: [] };
  const realSchemaFile = safeRealpath(tablesFile);
  const imported = new Set<string>();
  try {
    const schemas = parseStaticTableSchemas(readFileSync(realSchemaFile, "utf8"), {
      filePath: realSchemaFile,
      resolveModule: createContainedModuleResolver(realRoot, (resolvedRealPath) => {
        if (resolvedRealPath !== realSchemaFile) {
          imported.add(resolvedRealPath);
        }
      }),
    });
    return { schemas, importedRealFiles: [...imported].sort() };
  } catch {
    return { schemas: new Map(), importedRealFiles: [] };
  }
}

function openMapperProject(
  state: MapperServerState,
  configFileName: string,
  projectHandle: string,
): OpenProjectResult {
  const projectRoot = projectRootFromConfig(configFileName);
  const realRoot = safeRealpath(projectRoot);
  const layout = readProjectContentLayout(realRoot);
  const tablesFile = resolve(projectRoot, layout.tablesSchemaFile);
  const tablesLexical = resolve(realRoot, layout.tablesSchemaFile);
  const tablesSt = lstatSync(tablesLexical, { throwIfNoEntry: false });
  const tablesContained =
    isPathInsideDir(tablesLexical, realRoot) &&
    (tablesSt?.isSymbolicLink()
      ? existsSync(tablesLexical) && isPathInsideDir(safeRealpath(tablesLexical), realRoot)
      : !existsSync(tablesLexical) || isPathInsideDir(safeRealpath(tablesLexical), realRoot));
  const loadedSchemas = tablesContained
    ? loadStaticTableSchemas(tablesLexical, realRoot)
    : { schemas: new Map<string, StaticTableSchema>(), importedRealFiles: [] as string[] };
  const extraWatched = loadedSchemas.importedRealFiles.map((realDep) =>
    join(projectRoot, relative(realRoot, realDep)),
  );
  const watchedFiles = tablesContained
    ? [join(projectRoot, "takten.json"), tablesFile, ...extraWatched]
    : [join(projectRoot, "takten.json")];
  const configIdentity = computeConfigIdentity(projectRoot, watchedFiles);
  const tableSchemas = loadedSchemas.schemas;
  state.projects.set(projectHandle, {
    projectHandle,
    configFileName,
    projectRoot,
    configIdentity,
    watchedFiles,
    tableSchemas,
  });
  return { configIdentity, watchedFiles };
}

export interface JsonRpcResponseMessage {
  readonly jsonrpc: "2.0";
  readonly id: number | string;
  readonly result?: InitializeResult | OpenProjectResult | TransformResult | null;
  readonly error?: { readonly code: number; readonly message: string };
}

/** Handles one decoded TS 7.1.1-rc Content Mapper JSON-RPC request. Returns `null` for notifications. */
export function handleMapperMessage(
  state: MapperServerState,
  rawMessage: unknown,
): JsonRpcResponseMessage | null {
  const decodedReq = Schema.decodeUnknownResult(JsonRpcRequestSchema)(rawMessage);
  if (Result.isFailure(decodedReq)) {
    return null;
  }
  const request = decodedReq.success;
  if (request.id === undefined) {
    return null;
  }
  const { id, method, params } = request;

  switch (method) {
    case "initialize": {
      const parsed = Schema.decodeUnknownResult(InitializeParamsSchema)(params);
      if (Result.isFailure(parsed)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: parsed.failure.message },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          positionEncoding: "utf-16",
          diagnosticSource: CONTENT_MAPPER_DIAGNOSTIC_SOURCE,
        },
      };
    }

    case "openProject": {
      const parsed = Schema.decodeUnknownResult(OpenProjectParamsSchema)(params);
      if (Result.isFailure(parsed)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: parsed.failure.message },
        };
      }
      const result = openMapperProject(
        state,
        parsed.success.configFileName,
        parsed.success.projectHandle,
      );
      return { jsonrpc: "2.0", id, result };
    }

    case "closeProject": {
      const parsed = Schema.decodeUnknownResult(CloseProjectParamsSchema)(params);
      if (Result.isFailure(parsed)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: parsed.failure.message },
        };
      }
      state.projects.delete(parsed.success.projectHandle);
      return { jsonrpc: "2.0", id, result: null };
    }

    case "transform": {
      const parsed = Schema.decodeUnknownResult(TransformParamsSchema)(params);
      if (Result.isFailure(parsed)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: parsed.failure.message },
        };
      }
      const project = state.projects.get(parsed.success.projectHandle);
      const tableName = parsed.success.fileName.endsWith(".csv")
        ? basename(parsed.success.fileName, ".csv")
        : undefined;
      const tableSchema =
        tableName !== undefined ? project?.tableSchemas.get(tableName) : undefined;
      const result = transformContentFile(parsed.success.fileName, parsed.success.content, {
        tableSchema,
      });
      return { jsonrpc: "2.0", id, result };
    }

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
  }
}

function writeFrame(message: JsonRpcResponseMessage): void {
  const body = JSON.stringify(message);
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
}

/** Starts the Content-Length framed stdio JSON-RPC server used by TS 7.1.1-rc `tsc --lsp`. */
export function startContentMapperStdio(): void {
  const state = createMapperServerState();
  let buffer = Buffer.alloc(0);

  process.stdin.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (match === null) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }
      const contentLength = Number(match[1]);
      const frameEnd = headerEnd + 4 + contentLength;
      if (buffer.length < frameEnd) break;
      const payloadText = buffer.subarray(headerEnd + 4, frameEnd).toString("utf8");
      buffer = buffer.subarray(frameEnd);

      let decoded: unknown;
      try {
        decoded = JSON.parse(payloadText);
      } catch {
        continue;
      }
      const reply = handleMapperMessage(state, decoded);
      if (reply !== null) {
        writeFrame(reply);
      }
    }
  });
}

if (import.meta.main) {
  startContentMapperStdio();
}
