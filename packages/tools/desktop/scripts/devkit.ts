import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { CACHE, LOCAL_CACHE, resolveMainRepoCache } from "../src/toolchain/cache";
import { unpackDevkit } from "../src/toolchain/devkit";

const fallbackCache = CACHE !== LOCAL_CACHE ? CACHE : resolveMainRepoCache();

unpackDevkit(LOCAL_CACHE, fallbackCache).pipe(
  Effect.provide(Layer.merge(BunServices.layer, FetchHttpClient.layer)),
  BunRuntime.runMain,
);
