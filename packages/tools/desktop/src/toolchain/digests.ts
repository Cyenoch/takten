import { Effect, Schema } from "effect";

import recorded from "../../hutch-digests.json";

const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

const Archive = Schema.Struct({
  url: Schema.String.check(Schema.isPattern(/^https:\/\/github\.com\//)),
  bytes: Schema.Int.check(Schema.isGreaterThan(0)),
  sha256: Sha256,
});
export type Archive = typeof Archive.Type;

const Platform = Schema.Struct({
  hutch: Archive,
  core: Archive,
  /** Hutch downloads this one itself. `binary` is the digest of the program inside it, which is what we can check. */
  bun: Schema.Struct({ ...Archive.fields, binary: Sha256 }),
});

const Digests = Schema.Struct({
  electrobun: Schema.String,
  hutch: Schema.String,
  bun: Schema.String,
  platforms: Schema.Record(Schema.String, Platform),
});

const digests = Schema.decodeUnknownSync(Digests)(recorded);

export const VERSIONS = {
  electrobun: digests.electrobun,
  hutch: digests.hutch,
  bun: digests.bun,
} as const;

/** What we recorded for one system, with the name Hutch gives that system, e.g. `macos-arm64`. */
export type Toolchain = typeof Platform.Type & { readonly platform: string };

export class NoToolchainError extends Schema.TaggedError<NoToolchainError>()("NoToolchainError", {
  platform: Schema.String,
}) {
  override get message(): string {
    return `hutch-digests.json has nothing for ${this.platform}`;
  }
}

const SYSTEMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macos",
  linux: "linux",
  win32: "windows",
};

export const currentPlatformName = (): string =>
  `${SYSTEMS[process.platform] ?? process.platform}-${process.arch}`;

export const currentToolchainSync = (): Toolchain | undefined => {
  const platform = currentPlatformName();
  const found = digests.platforms[platform];
  return found ? { ...found, platform } : undefined;
};

/** The archives of the system this runs on. */
export const toolchain = Effect.suspend(() => {
  const found = currentToolchainSync();
  return found
    ? Effect.succeed(found)
    : Effect.fail(new NoToolchainError({ platform: currentPlatformName() }));
});
