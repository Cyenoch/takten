import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { enginePackages, MINI_GAME_TARGETS, platformOf } from "@takten/tools-host";

import type { BuildOutput, CheckResult } from "./build";
import type { ConfiguredGame } from "./configuredGame";

/** What `AppBuilder.use` throws. */
const MISSING = /^\[app\] plugin "(.+?)" requires "(.+?)"/;

const missingIn = ({ failure }: ConfiguredGame) => {
  const [, plugin, missing] = MISSING.exec(failure?.message ?? "") ?? [];
  return plugin === undefined || missing === undefined ? undefined : { plugin, missing };
};

/** "spritePlugin of @takten/sprite" for "sprite"; undefined for a plugin that no package of the engine exports. */
function engineExport(plugin: string): string | undefined {
  for (const [name, index] of enginePackages("game")) {
    // Not `@takten/<name>/testing`.
    if (!/^@takten\/[^/]+$/.test(name)) continue;
    const exported = readFileSync(index, "utf8");
    const dir = dirname(index);
    for (const path of new Bun.Glob("**/*.ts").scanSync({ cwd: dir })) {
      if (path.endsWith(".test.ts") || path.startsWith("testing")) continue;
      const text = readFileSync(join(dir, path), "utf8");
      // Other things have names too, but no `requires` or `build` after them.
      const at = text.search(
        new RegExp(`\\bname: "${RegExp.escape(plugin)}",\\s+(?:requires: \\[|(?:async )?build\\b)`),
      );
      if (at < 0) continue;
      const [, made] =
        [...text.slice(0, at).matchAll(/^export (?:const|function) (\w+)/gm)].at(-1) ?? [];
      if (made !== undefined && new RegExp(`\\b${made}\\b`).test(exported))
        return `${made} of ${name}`;
    }
  }
  return undefined;
}

function howToAdd(plugin: string): string {
  if (plugin === "render") {
    return "add a render backend before it, e.g. pixiRender of @takten/render-pixi";
  }
  return `add ${engineExport(plugin) ?? `the plugin "${plugin}"`} before it`;
}

/**
 * The tools play with a renderer that needs no other plugins, so only players would see that one of the real renderer is
 * missing.
 */
export function missingPlugins({ configured }: BuildOutput): CheckResult[] {
  const { failure } = configured;
  const found = missingIn(configured);
  if (!failure || !found) return [];
  const { message: _, device: __, ...place } = failure;
  return [
    {
      severity: "error",
      ...place,
      message: `the plugin "${found.plugin}" needs "${found.missing}", which is not added before it, so the game does not start`,
      fix: howToAdd(found.missing),
    },
  ];
}

/** Services of a mini game look for their host when the app is built, which no build does. */
export function wrongTarget({ configured, target }: BuildOutput): CheckResult[] {
  const platform = platformOf(target);
  return MINI_GAME_TARGETS.filter((host) => host !== platform).flatMap((host) =>
    configured[`${host}Services`].map((place) => ({
      severity: "error",
      ...place,
      message: `${host}Services() works only on ${host}, so the game does not start`,
      fix: `add it only where import.meta.env.PLATFORM is "${host}"`,
    })),
  );
}

/** Any other reason why `configure` does not return the game. */
export function failedConfigure({ configured, target, render }: BuildOutput): CheckResult[] {
  const { failure } = configured;
  if (!failure || missingIn(configured)) return [];
  const { message, device, ...place } = failure;
  if (!device) return [{ severity: "error", ...place, message: `configure() fails: ${message}` }];
  const fix =
    "take everything from `Platform`, and what only a device has in a `Layer` of a plugin";
  // A call that was seen has decided it.
  if (
    platformOf(target) === "web" &&
    render.unused !== undefined &&
    configured.pixiRender.length === 0
  ) {
    return [
      {
        severity: "error",
        ...place,
        message: `cannot tell whether the release needs the code of WebGPU, because configure() fails without a device: ${message}`,
        fix,
      },
    ];
  }
  return [
    {
      severity: "warning",
      ...place,
      message: `cannot tell whether plugins are missing, because configure() fails without a device: ${message}`,
      fix,
    },
  ];
}
