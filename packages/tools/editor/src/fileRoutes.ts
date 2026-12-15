import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { BuildServiceKey, type OwnedFileInfo } from "@takten/build";
import {
  assetUses,
  codeUses,
  freeName,
  STAGED_FILES,
  type AssetUse,
  type CodeUse,
} from "@takten/commands";
import { logger } from "@takten/log";
import { documentKind } from "@takten/scene";
import { OutsideProjectError, ProjectFiles, type LiveSession } from "@takten/session";
import {
  definePlugin,
  ProjectServiceKey,
  ServerServiceKey,
  type DuplicateRegistrationError,
  type ProjectNotOpenError,
} from "@takten/tools-host";
import { Effect, Layer, Result, Schema, type Scope } from "effect";

import { decodeStrictJsonBody, MAX_CODE_JSON_BODY_BYTES, refusePostRequest } from "./authGuard";
import { UPLOAD_LIMIT } from "./plugins/assets/model";

const log = logger("editor");

/** Files that name others: code and settings, not documents. */
const CODE = /\.(?:[cm]?[jt]sx?|json)$/;

/** Where an upload waits, and the free name it will have in the assets folder. */
export interface Upload {
  readonly from: string;
  readonly to: string;
}

export interface FileUses {
  /** In scenes, prefabs and data files, also those not saved yet. */
  readonly places: readonly AssetUse[];
  /** In code and `takten.json`, which renaming does not change. */
  readonly lines: readonly CodeUse[];
}

const usesBody = Schema.Struct({
  file: Schema.String,
  isFolder: Schema.Boolean,
});
const sizeBody = Schema.Struct({ file: Schema.String });
const ownersBody = Schema.Struct({
  files: Schema.Array(Schema.String).check(Schema.isMaxLength(10_000)),
});

/** `path` itself, or something in the folder `path`. */
const isWithin = (path: string, file: string) => file === path || file.startsWith(`${path}/`);

const fail = (status: number, message: string) => new Response(message, { status });

const isLink = async (path: string): Promise<boolean | null> => {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/**
 * Empties the waiting room of uploads and deleted files, whose undo steps are gone with the last run. Nothing else of
 * `.takten` is touched, and nothing that a link there leads to.
 */
export async function clearStaged(root: string): Promise<void> {
  const engine = join(root, ".takten");
  const linked = await isLink(engine);
  if (linked === null) return;
  if (linked) {
    log.warn("{engine} is a link; the files waiting in it are left alone", { engine });
    return;
  }
  // `rm` removes a link itself and never what it points to.
  await rm(join(root, STAGED_FILES), { recursive: true, force: true });
}

/** Reads at most `limit` bytes; null if there are more. */
async function readLimited(request: Request, limit: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length") ?? 0) > limit) return null;
  if (!request.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Where upper and lower case are the same, and both ways to write `é`, two such names are one file. */
const sameOnDisk = (path: string) => path.normalize("NFC").toLowerCase();

/** A file name without folders, that the project lists. */
const isPlainName = (name: string) =>
  name !== "" && name.length <= 200 && !/[/\\\0]|^\./.test(name) && name.trim() === name;

export interface FileRoutesOptions {
  readonly session: LiveSession;
  readonly limit?: number;
}

/** Registers the resources panel HTTP routes for the caller's `Scope`. */
export const mountFileRoutes = ({
  session,
  limit = UPLOAD_LIMIT,
}: FileRoutesOptions): Effect.Effect<
  void,
  ProjectNotOpenError | DuplicateRegistrationError,
  Scope.Scope | BuildServiceKey | ProjectServiceKey | ServerServiceKey
> =>
  Effect.gen(function* () {
    const projectService = yield* ProjectServiceKey;
    const build = yield* BuildServiceKey;
    const server = yield* ServerServiceKey;
    const { root } = yield* projectService.current;
    yield* Effect.promise(() => clearStaged(root));
    const files = yield* Effect.promise(() => ProjectFiles.open(root));
    const origin = new URL(session.url).origin;
    /** The places that waiting files were promised, by where they wait. */
    const promised = new Map<string, string>();
    const isWaiting = ([from]: readonly [string, string]) => existsSync(join(root, from));
    const assetsFolder = () => relative(root, session.project.assetsDir).replaceAll("\\", "/");
    const owner = "file-routes";

    const auth = { origin, token: session.token };
    const json = <A>(
      path: string,
      schema: Schema.Decoder<A, never>,
      answer: (body: A) => Promise<unknown>,
      maxBytes?: number,
    ) =>
      server.route(
        path,
        async (request) => {
          const refused = refusePostRequest(request, auth);
          if (refused) return refused;
          const parsed = await decodeStrictJsonBody(request, schema, maxBytes);
          if (Result.isFailure(parsed)) return parsed.failure;
          return Response.json(await answer(parsed.success));
        },
        owner,
      );

    yield* json("/_editor/assetUses", usesBody, async ({ file, isFolder }): Promise<FileUses> => {
      const users = session.documents.session;
      const texts = [];
      for (const path of files.list()) {
        const isCode =
          CODE.test(path) &&
          !isWithin(users.assetsDir, path) &&
          documentKind(path) === null &&
          users.kindOf(path) === undefined;
        const text = isCode ? await files.read(path) : null;
        if (text !== null) texts.push({ file: path, text });
      }
      const lines = codeUses(texts, file, { assetsDir: users.assetsDir, isFolder });
      return { places: assetUses(users, file), lines };
    });

    // Not while a rename is under way: the file can be gone for that long, and come back if it fails.
    yield* json("/_editor/assetSize", sizeBody, ({ file }) =>
      session.documents.inSession(() => files.size(file)),
    );

    yield* json(
      "/_editor/owners",
      ownersBody,
      async ({ files: asked }): Promise<Record<string, OwnedFileInfo>> =>
        Object.fromEntries(
          asked.flatMap((file) => {
            const info = build.ownerInfo(file);
            return info === undefined ? [] : [[file, info]];
          }),
        ),
      MAX_CODE_JSON_BODY_BYTES,
    );

    yield* server.route(
      "/_editor/upload",
      async (request) => {
        const refused = refusePostRequest(request, auth);
        if (refused) return refused;
        const { searchParams } = new URL(request.url);
        const name = searchParams.get("name") ?? "";
        const folder = searchParams.get("folder") ?? assetsFolder();
        if (!isPlainName(name)) return fail(400, `Not a file name: ${name}`);
        if (!isWithin(assetsFolder(), folder))
          return fail(403, `${folder} is outside the assets folder`);
        const { kindOf } = session.documents.session;
        if (documentKind(name) !== null || kindOf(name) !== undefined) {
          return fail(400, `${name} is a document; it cannot be uploaded`);
        }
        if (await isLink(join(root, ".takten"))) return fail(403, ".takten is a link");
        const waiting = `${STAGED_FILES}/${crypto.randomUUID()}`;
        let target: string;
        let staged: string;
        try {
          target = files.locate(folder);
          staged = files.locate(waiting);
        } catch (error) {
          if (!(error instanceof OutsideProjectError)) throw error;
          return fail(403, error.message);
        }
        const bytes = await readLimited(request, limit);
        if (!bytes) return fail(413, `Larger than ${limit} bytes`);

        const existing = await readdir(target).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        const waits = [...promised].filter(isWaiting).map(([, to]) => to);
        const taken = new Set(
          [...existing.map((entry) => `${folder}/${entry}`), ...waits].map(sameOnDisk),
        );
        const dot = name.lastIndexOf(".");
        const [stem, ending] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
        const free =
          freeName(stem, (each) => taken.has(sameOnDisk(`${folder}/${each}${ending}`))) + ending;
        const upload: Upload = { from: `${waiting}/${free}`, to: `${folder}/${free}` };
        await mkdir(staged, { recursive: true });
        await writeFile(join(staged, free), bytes, { flag: "wx" });
        promised.set(upload.from, upload.to);
        return Response.json(upload);
      },
      owner,
    );
  });

/** Routes of the resources panel. They answer only the editor's own page, with the token of this run. */
export const fileRoutes = (options: FileRoutesOptions) =>
  definePlugin({
    name: "file-routes",
    requires: [BuildServiceKey, ProjectServiceKey, ServerServiceKey],
    layer: () => Layer.effectDiscard(mountFileRoutes(options)),
  });
