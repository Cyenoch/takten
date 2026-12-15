import type { AssetsApi, AssetStatus } from "@takten/assets";

/** Why an effect that has to be played now is not there, and what to do about it. */
export function whyMissing(assets: AssetsApi, effect: number): string {
  if (effect === 0) {
    return "handle 0 is not a loaded particle effect (no asset path); pass a handle from Particles.effects.file() or Particles.effects.inline()";
  }
  let path = "";
  try {
    path = assets.nameOf(effect);
  } catch {
    return `handle ${effect} is not a loaded particle effect (unknown handle); pass a handle from Particles.effects.file() or Particles.effects.inline()`;
  }
  if (path === "") {
    return `handle ${effect} is not a loaded particle effect (no asset path); pass a handle from Particles.effects.file() or Particles.effects.inline()`;
  }
  const name = `"${path}"`;
  let status: AssetStatus;
  try {
    status = assets.status(effect);
  } catch {
    return `${name} (handle ${effect}) is not a loadable particle effect`;
  }
  if (status.state === "failed") {
    return `${name} (handle ${effect}) failed to load: ${status.error.message}`;
  }
  return `${name} is not loaded yet. Write its whole path in the code, and it is there before step 0. For a path that is put together at runtime, or a file that needs a subpackage, await assets.whenLoaded([effect]) first (handle ${effect})`;
}
