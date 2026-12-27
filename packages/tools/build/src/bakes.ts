import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { deserialize, serialize } from "node:v8";
import type { MapRecipe3D, NavigationAsset3D } from "@takten/navigation/spatial/map";
import type { GeometryShape3D } from "@takten/physics3d";
import type { FixedOccurrence3D } from "@takten/physics3d/authoring";
import type { ComponentRegistry, DocumentSet } from "@takten/scene";
import {
  acquireLeaseScoped,
  createTrackedParentDirs,
  ensureSafeEngineDirEffect,
  readContainedFileBytes,
  replaceFile,
} from "@takten/tools-host";
import { Effect, Fiber, Schema } from "effect";
import { engineSourceInputs } from "./engineResolver";
import { resolveBuildSibling } from "./sibling";
import { snapshotBakes } from "./snapshotBakes";

export { engineSourceInputs };

type Part = string | ArrayBufferView;

/** Hash the exact view, including its type and extent. Strings retain all UTF-16 code units. */
export function bakeFingerprint(...parts: readonly Part[]): string {
  const hash = new Bun.CryptoHasher("sha256");
  for (const part of parts) {
    const bytes =
      typeof part === "string"
        ? Buffer.from(part, "utf16le")
        : new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
    hash.update(`${Object.prototype.toString.call(part)}:${bytes.byteLength}:`).update(bytes);
  }
  return hash.digest("hex");
}

export interface BakeInputs {
  /** Identifies the producer and its output names. */
  readonly name: string;
  /** Generator code, dependencies and input files, absolute or relative to the project. */
  readonly files?: readonly string[];
  /** Additional parameters and in-memory bytes, in order. */
  readonly inputs?: readonly Part[];
  /** Media conversions have their own independently clearable cache. */
  readonly cache?: "media" | "bakes";
  readonly signal?: AbortSignal;
}

function bakeKey(root: string, canonical: string, { name, files = [], inputs = [] }: BakeInputs) {
  const prefix = resolve(root) + sep;
  const sources = files.map((file) => {
    const path = resolve(root, file);
    // Preserve the logical name of local files. Engine inputs are already
    // resolved to real paths even when the project is opened through an alias.
    const name = path.startsWith(prefix)
      ? path.slice(prefix.length)
      : relative(canonical, realpathSync(path));
    return bakeFingerprint(name.replaceAll(sep, "/"), readFileSync(path));
  });
  return bakeFingerprint(Bun.version, name, String(sources.length), ...sources, ...inputs);
}

type Outputs<K extends string> = Record<K, Uint8Array<ArrayBuffer>>;
const isOutputs = Schema.is(Schema.Record(Schema.String, Schema.Uint8Array));

const checksum = (key: string, payload: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(key).update(payload).digest();

function checkCachePath(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if ((stat && !stat.isFile()) || realpathSync(dirname(path)) !== dirname(path))
    throw new Error(`[bakes] expected a regular file at ${path} inside the cache`);
  return stat;
}

function readBake<K extends string>(path: string, key: string): Outputs<K> | undefined {
  if (!checkCachePath(path)) return;
  const bytes = readContainedFileBytes(path);
  const payload = bytes.subarray(32);
  if (!bytes.subarray(0, 32).equals(checksum(key, payload))) return;
  const outputs: unknown = deserialize(payload);
  return isOutputs(outputs) ? (outputs as Outputs<K>) : undefined;
}

/** Project script entry point. The producer returns every output together and leaves publication to its caller. */
export async function cachedBake<K extends string>(
  root: string,
  inputs: BakeInputs,
  make: () => Record<K, Uint8Array> | Promise<Record<K, Uint8Array>>,
): Promise<{ outputs: Outputs<K>; hit: boolean }> {
  inputs.signal?.throwIfAborted();
  const snapshot = snapshotBakes.get(root);
  const folder = inputs.cache === "media" ? "cache/media" : "cache/bakes";
  const task = Effect.gen(function* () {
    // Only the cache directory belongs to the owner. Sources always come from the captured tree.
    const dir = yield* ensureSafeEngineDirEffect(snapshot?.root ?? root);
    const fingerprint = () => bakeKey(root, dirname(dir), inputs);
    const key = yield* Effect.try({ try: fingerprint, catch: (cause) => cause });
    const parents = createTrackedParentDirs(dir, folder);
    if (!parents.ok) return yield* Effect.fail(new Error(`[bakes] ${dir}: ${parents.message}`));
    const file = join(dir, folder, key);
    const cached = yield* Effect.try({
      try: () => readBake<K>(file, key),
      catch: (cause) => cause,
    });
    if (cached) return { outputs: cached, hit: true };
    yield* acquireLeaseScoped(file + ".lock", { timeoutMs: Infinity });
    // Waiters can leave immediately. Hold the lease until the producer and any staged write settle.
    return yield* Effect.tryPromise({
      try: async () => {
        const checkActive = () => {
          inputs.signal?.throwIfAborted();
          if (snapshot?.scope.state._tag === "Closed")
            throw new Error(`[bakes] ${inputs.name} snapshot closed during generation`);
        };
        const verifyInputs = () => {
          checkActive();
          if (key !== fingerprint())
            throw new Error(`[bakes] ${inputs.name} inputs changed during generation`);
        };
        const published = readBake<K>(file, key);
        if (published) {
          verifyInputs();
          return { outputs: published, hit: true };
        }
        const result = await make();
        checkActive();
        // A subarray may share unrelated bytes with another output or its source.
        const outputs = Object.fromEntries(
          Object.entries<Uint8Array>(result).map(([name, bytes]) => [name, Uint8Array.from(bytes)]),
        ) as Outputs<K>;
        const payload = serialize(outputs);
        // replaceFile preserves links, while a cache must only replace its own files.
        checkCachePath(file);
        await replaceFile(file, Buffer.concat([checksum(key, payload), payload]), {
          beforeSwap: verifyInputs,
        });
        return { outputs, hit: false };
      },
      catch: (cause) => cause,
    }).pipe(Effect.uninterruptible);
  });
  return Effect.runPromise(Effect.scoped(task), {
    signal: inputs.signal,
    onFiberStart: snapshot && Fiber.runIn(snapshot.scope),
  });
}

// Bun keeps the loaded compiler for the lifetime of this process, including in the Editor.
let navigationCompiler: string | undefined;

function compilerFingerprint(): string {
  const entry = resolveBuildSibling(import.meta.dir, "navigation3d.ts");
  const map = Bun.resolveSync("@takten/navigation/spatial/map", import.meta.dir);
  const delaunator = Bun.resolveSync("delaunator/package.json", import.meta.dir);
  const sources = new Set([
    import.meta.path,
    ...engineSourceInputs([entry]),
    Bun.resolveSync("mathcat/package.json", import.meta.dir),
    Bun.resolveSync("three/package.json", import.meta.dir),
    delaunator,
    Bun.resolveSync("robust-predicates/package.json", dirname(delaunator)),
  ]);
  // The tile builder and the map codec can resolve different copies of navcat and its math library.
  for (const importer of [entry, map]) {
    const navcat = Bun.resolveSync("navcat/package.json", dirname(importer));
    sources.add(navcat);
    sources.add(Bun.resolveSync("mathcat/package.json", dirname(navcat)));
  }
  return bakeFingerprint(...Array.from(sources, (file) => readFileSync(file)));
}

type OnBake = (key: string, hit: boolean) => void;

// Bun's serializer can encode the same number as an integer or a double in different processes.
// Preserve field order and every numeric bit (including -0) without depending on that choice.
function navigationFingerprint(value: unknown) {
  const numbers: number[] = [];
  const layout = JSON.stringify(value, (_, field) => {
    if (typeof field !== "number") return field;
    numbers.push(field);
    return 0;
  });
  return bakeFingerprint(layout, Float64Array.from(numbers));
}

function geometryFingerprint(shape: GeometryShape3D) {
  switch (shape.kind) {
    case "compound":
      return navigationFingerprint(shape.parts);
    case "heightfield":
      return bakeFingerprint(
        shape.kind,
        Float64Array.of(shape.rows, shape.columns, shape.width, shape.depth),
        shape.heights,
      );
    case "trimesh":
      return bakeFingerprint(shape.kind, shape.vertices, shape.indices);
    case "hull":
      return bakeFingerprint(shape.kind, shape.vertices);
  }
}

function dimensions({ shape, hx, hy, hz, radius, halfHeight }: FixedOccurrence3D["collider"]) {
  switch (shape) {
    case "box":
      return [hx, hy, hz];
    case "sphere":
      return [radius];
    case "cylinder":
    case "capsule":
      return [radius, halfHeight];
    default:
      return [];
  }
}

export async function cachedMaps3D(
  root: string,
  recipes: readonly MapRecipe3D[],
  fixed: ReadonlyMap<string, readonly FixedOccurrence3D[]>,
  onBake?: OnBake,
): Promise<Record<string, NavigationAsset3D>> {
  const { bakeNavigation3D, navigationBakes3D, selectedCollision3D } =
    await import("./navigation3d");
  const compiler = (navigationCompiler ??= compilerFingerprint());
  // Catalog accessors copy the buffers. Read a shared source only once, before any tessellation.
  const shapes = new Map<GeometryShape3D, string>();
  const maps: Record<string, NavigationAsset3D> = {};
  for (const { key, recipe, occurrences } of navigationBakes3D(structuredClone(recipes), fixed)) {
    const { scene, profile, layers = 65535, bounds, ledge, areas, links } = recipe;
    const collision = selectedCollision3D(occurrences, layers, ledge?.layers).map(
      ({ id, world, collider, geometry, limited }) => {
        if (geometry && !shapes.has(geometry)) shapes.set(geometry, geometryFingerprint(geometry));
        return [
          id,
          world,
          collider.shape,
          dimensions(collider),
          limited,
          geometry && shapes.get(geometry),
        ];
      },
    );
    const inputs = navigationFingerprint({
      scene,
      profile,
      layers,
      bounds,
      ledge,
      areas,
      links,
      collision,
    });
    const { outputs, hit } = await cachedBake(
      root,
      { name: "navigation3d", inputs: [compiler, inputs] },
      () => {
        const asset = bakeNavigation3D(recipe, occurrences);
        return { data: Buffer.from(asset.data), digest: Buffer.from(asset.digest) };
      },
    );
    const decoder = new TextDecoder();
    maps[key] = { data: decoder.decode(outputs.data), digest: decoder.decode(outputs.digest) };
    onBake?.(key, hit);
  }
  return maps;
}

/** Resolve in-memory documents using the same map cache as type generation and packaging. */
export async function cachedDocumentMaps3D(
  root: string,
  recipes: readonly MapRecipe3D[],
  documents: DocumentSet,
  registry: ComponentRegistry,
  onBake?: OnBake,
) {
  const { documentMapOccurrences3D } = await import("./navigation3d");
  return cachedMaps3D(
    root,
    recipes,
    documentMapOccurrences3D(recipes, documents, registry),
    onBake,
  );
}
