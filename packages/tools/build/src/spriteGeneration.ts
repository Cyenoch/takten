import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  readRegularFileBytes,
  sha256Hex,
  writeProjectRegularFileAtomicAsync,
  type Project,
} from "@takten/tools-host";
import { Result, Schema as S } from "effect";
import type { Asset } from "./assets";

const hash = S.String.check(S.isPattern(/^[0-9a-f]{64}$/));
const file = S.Struct({
  path: S.String.check(
    S.isPattern(/^sprites\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/\d+-\d+(?:\/\d+\.png|\.clip\.json)$/),
  ),
  digest: hash,
  content: S.String,
});
const generation = S.Struct({
  version: S.Literal(1),
  integrity: hash,
  candidateHash: hash,
  files: S.Array(file).check(S.isMinLength(2), S.isMaxLength(8192)),
  frames: S.Array(S.JsonObject).check(S.isMinLength(1), S.isMaxLength(4096)),
  frame: S.JsonObject,
  inputs: S.JsonObject,
});
const decode = S.decodeUnknownSync(S.fromJsonString(generation));
export const spriteBundleLimit = 48 * 1024 * 1024;
export function isSpriteManifest(path: string) {
  return path.startsWith("sprite-bakes/") && path.endsWith(".spritebake");
}

export function spriteManifest(name: string) {
  return "sprite-bakes/" + name + ".spritebake";
}
export function readSpriteGeneration(bytes: Uint8Array, name: string) {
  const bundle = decode(new TextDecoder().decode(bytes), { onExcessProperty: "error" });
  const { integrity, ...payload } = bundle;
  if (sha256Hex(JSON.stringify(payload)) !== integrity)
    throw new Error(spriteManifest(name) + ": changed generation");
  const prefix = "sprites/" + name + "/";
  const seen = new Set<string>();
  for (const { path, digest, content } of bundle.files) {
    if (
      !path.startsWith(prefix) ||
      seen.has(path) ||
      sha256Hex(Buffer.from(content, "base64")) !== digest
    )
      throw new Error(spriteManifest(name) + ": duplicate, foreign or changed file " + path);
    seen.add(path);
  }
  return bundle;
}
export function currentSprites(root: string, name: string) {
  const path = spriteManifest(name);
  const result = readRegularFileBytes(join(root, path), spriteBundleLimit, path, {
    boundaryRoot: root,
  });
  if (Result.isFailure(result)) {
    if (result.failure.reason === "not-found") return null;
    throw result.failure;
  }
  try {
    return {
      digest: sha256Hex(result.success),
      bundle: readSpriteGeneration(result.success, name),
    };
  } catch (cause) {
    throw new Error(path + ": invalid generation: " + String(cause).slice(0, 512), { cause });
  }
}

/** The snapshot owns the bundle. Every build resolves immutable physical paths by content. */
const pinned = Symbol("sprite inputs");
type SpriteProject = Project & { readonly [pinned]?: readonly Asset[] };
export function pinSpriteInputs(project: Project): SpriteProject {
  return { ...project, [pinned]: spriteAssets(project) };
}
export function spriteAssets(project: SpriteProject): readonly Asset[] {
  if (project[pinned]) return project[pinned];
  const result: Asset[] = [];
  const dir = join(project.root, "sprite-bakes");
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return result;
  if (!stat.isDirectory()) throw new Error("Expected regular sprite-bakes directory");
  for (const base of readdirSync(dir).sort()) {
    if (!base.endsWith(".spritebake")) continue;
    const file = "sprite-bakes/" + base;
    const name = base.slice(0, -".spritebake".length);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name))
      throw new Error("Invalid sprite bundle name " + file);
    const current = currentSprites(project.root, name);
    if (!current) throw new Error("Missing sprite generation " + file);
    for (const entry of current.bundle.files) {
      const { path, digest } = entry;
      const cache =
        ".takten/cache/sprites/" + digest + (path.endsWith(".png") ? ".png" : ".clip.json");
      const content = Buffer.from(entry.content, "base64");
      result.push({
        path,
        file: join(project.root, cache),
        bytes: content.length,
        sprite: { cache, digest, content, manifest: file, generation: current.digest },
      });
    }
  }
  return result;
}

export function spriteDigests(assets: readonly Asset[] = []) {
  const generations: Record<string, string> = Object.create(null);
  for (const { sprite } of assets) if (sprite) generations[sprite.manifest] = sprite.generation;
  return Object.keys(generations).length ? { spriteGenerations: generations } : {};
}

/** The atlas importer needs regular files. Concurrent builds can share a verified cache entry. */
export async function prepareSprites(project: Project) {
  const ready = new Set<string>();
  for (const { sprite } of spriteAssets(project)) {
    const { cache, digest, content } = sprite!;
    if (ready.has(cache)) continue;
    ready.add(cache);
    const result = await writeProjectRegularFileAtomicAsync(project.root, cache, content, {
      expectedBytes: null,
      maxBytes: spriteBundleLimit,
    });
    if (result.kind === "invalid-target") throw new Error(cache + ": " + result.message);
    if (result.kind === "conflict" && result.baseHash !== digest)
      throw new Error("Changed sprite cache: " + cache);
  }
}
