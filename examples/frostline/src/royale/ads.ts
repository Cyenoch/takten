import { sights, type AttachmentsRow, type WeaponsRow } from "@project/tables";
import type { Cursor } from "@takten/ecs";
import { button, type VirtualButtonDef } from "@takten/input";
import { v2 } from "@takten/math";
import type { TablesApi } from "@takten/tables";
import { bindings, buttons, type Action, type Aim } from "./control";
import { fittedStats } from "./handling";

interface Loadout {
  gun: WeaponsRow;
  optic?: AttachmentsRow;
  stock?: AttachmentsRow;
  barrel?: AttachmentsRow;
}

interface SightInput {
  levels: number;
  mode: "hold" | "toggle";
  ownership: "play" | "captured" | "closing";
  /** Standing permission after locomotion, equipment and life transitions. */
  allowed: boolean;
  /** Zero keeps the selected endpoint. */
  zoom: number;
}

const triggers = buttons.ads | buttons.fire;

/** The HUD supplies the safe-area placement of its ADS control. */
export function sightBindings(touch: VirtualButtonDef) {
  return {
    ads: button({ ...bindings.ads, gamepadButtons: [6], touch }),
    fire: button({ ...bindings.fire, gamepadButtons: [7] }),
  };
}

/** Run before the weapon trigger. Other actions own their own edge bits. */
export function stepAds(
  tables: TablesApi,
  aim: Cursor<typeof Aim.schema>,
  action: Cursor<typeof Action.schema>,
  { gun, optic, stock, barrel }: Loadout,
  input: SightInput,
) {
  const held = input.levels & triggers;
  const playing = input.ownership === "play";
  const allowed =
    playing && input.allowed && action.kind === "idle" && !(input.levels & buttons.sprint);
  const block = !playing ? triggers : allowed ? 0 : buttons.ads;
  action.suppressedLevels =
    (action.suppressedLevels & ~triggers) | ((action.suppressedLevels | block) & held);
  const active = held & ~action.suppressedLevels;
  const pressed = active & ~action.previousLevels;
  action.previousLevels = (action.previousLevels & ~triggers) | held;
  if (!allowed) aim.ads = false;
  else if (input.mode === "hold") aim.ads = !!(active & buttons.ads);
  else if (pressed & buttons.ads) aim.ads = !aim.ads;

  const handling = stock ? fittedStats(gun, stock) : gun;
  const muzzle = barrel ? fittedStats(gun, barrel) : gun;
  const steps = handling.adsSteps;
  // Snap the final fraction despite the Arena's f32 blend rounding.
  const next = aim.blend + (aim.ads ? 1 : -1) / steps;
  aim.blend = !allowed || next < 1e-6 ? 0 : next > 1 - 1e-6 ? 1 : next;
  const zoom = (playing ? input.zoom : 0) || aim.zoom;
  aim.zoom = optic && zoom === optic.maxZoom ? zoom : (optic?.minZoom ?? 1);
  const hip = tables.get(sights, "hip");
  const sight = optic
    ? tables.tryGet(sights, "optic-" + aim.zoom + "x")
    : tables.get(sights, "iron");
  if (!sight) throw new Error("[frostline] missing sight for zoom " + aim.zoom);
  const blend = aim.blend;
  const recoil = v2.lerpScalar(1, gun.adsRecoil, blend);
  return {
    fire: !!(active & buttons.fire),
    firePressed: !!(pressed & buttons.fire),
    blend,
    range: gun.range,
    height: v2.lerpScalar(hip.height, sight.height, blend),
    cone: v2.lerpScalar(hip.cone, sight.cone, blend),
    reach: v2.lerpScalar(Math.min(gun.range, hip.reach), Math.min(gun.range, sight.reach), blend),
    strafe: v2.lerpScalar(1, handling.strafe, blend),
    spread: v2.lerpScalar(muzzle.hipSpread, gun.adsSpread, blend),
    verticalKick: muzzle.verticalKick * recoil,
    lateralKick: muzzle.lateralKick * recoil,
  };
}
